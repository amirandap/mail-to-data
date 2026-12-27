'use strict'
/**
 * parsers/scotiabank-pago-instante.js
 *
 * Parses Scotiabank "Pago al Instante" transfer confirmation emails saved as PDF.
 * Two subtypes:
 *
 *   "recibido" — credit received to account ***4444:
 *     "Ha recibido un crédito a su cuenta ***4444 por un Pago al Instante
 *      realizado desde Banco Popular por valor de $1,111.00 DOP."
 *     Date from email header: "Date: January 10, 2025 at 8:54 PM"
 *
 *   "realizado" — outgoing transfer from account ***4444:
 *     "Hemos recibido y procesado su solicitud de Pago al Instante en
 *      línea desde su cuenta ***4444 con el siguiente detalle:
 *        • Cuenta destino: ***0000
 *        • Banco: BANCO POPULAR DOMINICANO, S.A.
 *        • Monto: $2,222.00 DOP
 *        • Número de Referencia: E000000.A00000"
 *     Date from email header.
 */

const path = require('path')
const { pdfToText } = require('./utils/pdf-utils')
const { parseMonto: parseMontoNumber, monthNumber } = require('./utils/common')

/**
 * Parse email Date header: "January 10, 2025 at 8:54 PM" → "10/01/2025"
 */
function parseEmailDate(str) {
  if (!str) return null
  const m = /(\w+)\s+(\d{1,2}),?\s+(\d{4})\s+at\s+/i.exec(str)
  if (!m) return null
  const mon = monthNumber(m[1])
  if (!mon) return null
  return `${m[2].padStart(2, '0')}/${mon}/${m[3]}`
}

// ── Email header lines ───────────────────────────────────────────────────────
// ANCHORED to the start of a line (`^` with the `m` flag). Unanchored,
// /Date:\s*(.+)/i matched inside "Update:" and /Subject:\s*(.+)/i matched
// inside "Mandate:" — both words appear in the body of these confirmations,
// so the parser could read its date and its subtype out of a sentence.
const RE_HDR_DATE    = /^[ \t]*Date:[ \t]*(.+)$/im
const RE_HDR_SUBJECT = /^[ \t]*Subject:[ \t]*(.+)$/im

/**
 * Parse email Date header → ISO: "2025-01-10"
 */
function parseEmailDateIso(str) {
  const dmy = parseEmailDate(str)
  if (!dmy) return null
  const [d, m, y] = dmy.split('/')
  return `${y}-${m}-${d}`
}

/**
 * Parse monto: "$1,000.00 DOP" or "$1,000.00" → { monto: 1000, moneda: 'DOP' }
 *
 * Keeps its {monto, moneda} shape (callers destructure it) but delegates the
 * NUMBER to the shared `parseMonto`, so it no longer has its own opinion about
 * thousands separators. PDF line breaks can split an amount ("$34,000. 00"),
 * so interior whitespace is removed before parsing.
 */
function parseMonto(str) {
  if (!str) return { monto: null, moneda: 'DOP' }
  const m = /\$([\d,]+\.\s*\d{2})\s*(DOP|USD)?/i.exec(str)
  if (!m) return { monto: null, moneda: 'DOP' }
  return {
    monto:  parseMontoNumber(m[1].replace(/\s+/g, '')),
    moneda: (m[2] || 'DOP').toUpperCase(),
  }
}

/**
 * Detect if a PDF is a Scotiabank "Pago al Instante" confirmation.
 */
function detect(text) {
  return /scotiabank/i.test(text) && /pago al instante/i.test(text)
}

/**
 * Parse a single Scotiabank "Pago al Instante" PDF.
 * @returns {{ subtipo, fecha, fechaIso, monto, moneda, cuentaOrigen, cuentaDestino,
 *             bancoOrigen, bancoDestino, referencia, fileName }} or null
 */
function parseOne(filePath) {
  const { layout } = pdfToText(filePath)
  // Collapse all whitespace to single spaces for reliable regex matching
  // (PDF layout splits amounts/words across lines)
  const text = layout.replace(/\s+/g, ' ')

  if (!detect(text)) return null

  // Extract Date from email header
  const dateMatch = layout.match(RE_HDR_DATE)
  const fecha = dateMatch ? parseEmailDate(dateMatch[1]) : null
  const fechaIso = dateMatch ? parseEmailDateIso(dateMatch[1]) : null

  if (!fecha) return null

  const fileName = path.basename(filePath)

  // Determine subtipo from Subject line (not body, since "realizado" body contains "recibido" too)
  const subjectMatch = layout.match(RE_HDR_SUBJECT)
  const subject = subjectMatch ? subjectMatch[1].trim() : ''
  const isRealizado = /realizado/i.test(subject)

  if (!isRealizado) {
    // ── "recibido" subtype ──────────────────────────────────────────────
    const acctMatch = text.match(/cuenta\s+\*{3}(\d+)/i)
    const bankAmount = text.match(/desde\s+(.+?)\s+por\s+valor\s+de\s+/si)
    // Amount may have spaces due to PDF line breaks: "$34,000. 00 DOP"
    const amtMatch = text.match(/por\s+valor\s+de\s+\$([\d,]+\.\s*\d{2})\s*(DOP|USD)?/i)

    const { monto, moneda } = amtMatch
      ? { monto: parseMontoNumber(amtMatch[1].replace(/\s+/g, '')), moneda: (amtMatch[2] || 'DOP').toUpperCase() }
      : { monto: null, moneda: 'DOP' }

    return {
      subtipo: 'recibido',
      fecha,
      fechaIso,
      monto,
      moneda,
      cuentaOrigen: null,
      cuentaDestino: acctMatch ? acctMatch[1] : null,
      bancoOrigen: bankAmount ? bankAmount[1].replace(/\s+/g, ' ').trim() : null,
      bancoDestino: 'Scotiabank',
      referencia: null,
      fileName,
    }
  }

  // ── "realizado" subtype ─────────────────────────────────────────────
  const srcAcct = text.match(/desde\s+su\s+cuenta\s+\*{3}(\d+)/i)
  const destAcct = text.match(/Cuenta\s+destino:\s*\*{3}(\d+)/i)
  const destBank = text.match(/Banco:\s*(.+?)(?:\s*•|\s*Monto)/i)
  // Amount may have spaces: "$13,500. 00 DOP"
  const amtMatch = text.match(/Monto:\s*\$([\d,]+\.\s*\d{2})\s*(DOP|USD)?/i)
  const refMatch = text.match(/Referencia:\s*(\S+)/i)

  const { monto, moneda } = amtMatch
    ? { monto: parseMontoNumber(amtMatch[1].replace(/\s+/g, '')), moneda: (amtMatch[2] || 'DOP').toUpperCase() }
    : { monto: null, moneda: 'DOP' }

  return {
    subtipo: 'realizado',
    fecha,
    fechaIso,
    monto,
    moneda,
    cuentaOrigen: srcAcct ? srcAcct[1] : null,
    cuentaDestino: destAcct ? destAcct[1] : null,
    bancoOrigen: 'Scotiabank',
    bancoDestino: destBank ? destBank[1].replace(/\s+/g, ' ').trim() : null,
    referencia: refMatch ? refMatch[1] : null,
    fileName,
  }
}

// `parseAll(dir)` used to live here: it walked a DIRECTORY with fs.readdirSync
// and console.log'd a summary. This is a stateless HTTP service that receives
// ONE file per request and has no directory to walk, so nothing could call it.
// Removed along with the `fs` import it was the only user of.

/**
 * Build a canonical filename for the receipt.
 * Pattern: scotiabank_pago_SUBTIPO_YYYY_MM_DD_AMOUNT.pdf
 */
function canonicalName(parsed) {
  const [d, m, y] = parsed.fecha.split('/')
  const amt = parsed.monto ? String(Math.round(parsed.monto)) : '0'
  const bank = (parsed.subtipo === 'recibido' ? parsed.bancoOrigen : parsed.bancoDestino) || ''
  // Named `bankNameSlug`, not `bankSlug`: this is a filename-safe rendering of
  // whatever bank name the receipt printed (which may be a bank this service
  // has no parser for), NOT the canonical bank id that `banks.bankId()` returns.
  // The old name collided with the repo-wide bankSlug() helper and read as if
  // it produced a canonical id.
  const bankNameSlug = bank.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_').replace(/(^_|_$)/g, '').slice(0, 30)
  return `scotiabank_pago_${parsed.subtipo}_${y}_${m}_${d}_${amt}_${bankNameSlug}.pdf`
}

module.exports = { detect, parseOne, canonicalName, parseEmailDate, parseEmailDateIso, parseMonto }
