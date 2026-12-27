'use strict'
/**
 * parsers/dgii-verify.js
 *
 * The QR on a Dominican e-CF invoice encodes a URL to DGII's own
 * "ConsultaTimbre" verification page (https://ecf.dgii.gov.do/eCF/ConsultaTimbre?...).
 * A plain GET returns a server-rendered HTML table — no JS execution needed,
 * confirmed empirically. This is the most authoritative source available:
 * it's DGII's own record of the invoice, including whether they accepted it
 * (`Estado`), not just what the PDF/vendor claims.
 *
 * isDgiiVerifyUrl(url)  → boolean
 * fetchAndParse(url)    → { rncEmisor, razonSocialEmisor, rncComprador,
 *                           razonSocialComprador, ncf, fechaEmision,
 *                           totalItbis, montoTotal, estado }
 */

const { parseMonto } = require('./utils/common')

/** Hard timeout for the DGII round-trip. */
const DGII_TIMEOUT_MS = 15_000

function isDgiiVerifyUrl(url) {
  return /^https:\/\/ecf\.dgii\.gov\.do\/eCF\/ConsultaTimbre\?/i.test(url || '')
}

function extractRow(html, label) {
  // <th ...>Label</th> ... <td>Value</td> — label and value may span multiple
  // lines/attributes, so match loosely and strip tags/entities from the value.
  // `label` may contain a bare accented char (e.g. 'ó') standing in for either
  // the literal character or its numeric HTML entity (DGII serves `&#xF3;`,
  // 7 chars) — expand it to a pattern that matches either form.
  const pattern = label.replace(/ó/g, '(?:ó|&#x?[fF]3;?)')
  const re = new RegExp(`<th[^>]*>\\s*${pattern}\\s*</th>\\s*<td[^>]*>([\\s\\S]*?)</td>`, 'i')
  const m = html.match(re)
  if (!m) return null
  return m[1]
    .replace(/&#xF3;/gi, 'ó')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim() || null
}

/** DGII prints '-' for an absent amount. Everything else goes to `parseMonto`. */
function monto(v) {
  if (!v || v === '-') return null
  return parseMonto(v)
}

async function fetchAndParse(url) {
  // `redirect: 'manual'` — this URL is reconstructed from a QR code on a piece
  // of paper, so it is attacker-influenced input. Following redirects would let
  // a tampered QR bounce this request to an arbitrary host (including internal
  // ones) and have its HTML parsed as if DGII had answered. The timeout keeps a
  // slow or hanging DGII from pinning the request open indefinitely.
  const res = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(DGII_TIMEOUT_MS),
  })
  if (res.status >= 300 && res.status < 400) {
    throw new Error(
      `DGII ConsultaTimbre redirected (HTTP ${res.status}); refusing to follow — the verification ` +
      `response must come from ecf.dgii.gov.do itself`
    )
  }
  if (!res.ok) throw new Error(`DGII ConsultaTimbre HTTP ${res.status}`)
  const html = await res.text()

  const estado = extractRow(html, 'Estado')
  if (!estado) {
    // Page loaded but doesn't have the expected table — DGII may have changed
    // the markup, or the QR params didn't match a real record.
    throw new Error('DGII response did not contain the expected verification table')
  }

  return {
    rncEmisor:             extractRow(html, 'RNC Emisor'),
    razonSocialEmisor:     extractRow(html, 'Razón social emisor'),
    rncComprador:          extractRow(html, 'RNC Comprador'),
    razonSocialComprador:  extractRow(html, 'Razón social comprador'),
    ncf:                   extractRow(html, 'e-NCF'),
    fechaEmision:          extractRow(html, 'Fecha de Emisión'),
    totalItbis:            monto(extractRow(html, 'Total de\\s*ITBIS')),
    montoTotal:            monto(extractRow(html, 'Monto Total')),
    estado,
  }
}

module.exports = { isDgiiVerifyUrl, fetchAndParse }
