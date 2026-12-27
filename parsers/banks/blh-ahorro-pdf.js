'use strict'
/**
 * parsers/banks/blh-ahorro-pdf.js
 * Parser for Banco López de Haro (BLH) savings account ("CUENTA AHORRO
 * EMPRESARIAL" / "CTA AHORRO EMPRESAS US$") PDF statements.
 *
 * Much simpler layout than Scotiabank/Popular: full ISO-ish dates
 * ("2026/06/30", no year inference needed), no vertical watermark, and one
 * row per transaction — no multi-line continuation observed in the two real
 * statements this was built against (account ...0001 DOP, ...0002 USD, both
 * EMPRESA EJEMPLO SRL, corte 2026/06/30). If a future statement DOES wrap a
 * description across lines, it will currently just produce a shorter
 * `concepto` for that row rather than crash — worth revisiting once a real
 * sample shows the wrapped shape.
 *
 * Column layout (pdftotext -layout preserves x-position via whitespace):
 *   Fecha | Transacción | Ref. | Retiros | Depósitos | Saldo
 * Each data row has a Saldo (always last numeric token on the line) and AT
 * MOST one of Retiros/Depósitos (a pure "BALANCE ANTERIOR" row has only
 * Saldo, no movement — correctly skipped, it isn't a transaction). Ref. is
 * excluded from ever being mistaken for one of those because it's an integer
 * with no decimal point (amounts always have ".NN"), so it never matches the
 * amount regex.
 *
 * Which column a movement amount belongs to is decided by which column
 * REGION its END offset falls into (`tok.end <= depositosCol` → Retiros,
 * else `<= saldoCol` → Depósitos) — NOT by nearest header-start distance.
 * Amounts are right-aligned within their column, so a short Retiros value
 * can end up character-wise closer to the *next* header's start than to its
 * own (a real "0.03" retención landed 11 chars from "Retiros" but only 9
 * from "Depósitos" — nearest-start classified it as a deposit, flipping a
 * debit into a credit). Region membership by end-offset doesn't have that
 * failure mode.
 */

const { bankId } = require('../../banks')
const { parseMonto } = require('../../money')
const { deriveTipo, normalizeConcepto, warn } = require('../utils/common')

function detect(layoutText) {
  return /BANCO L[OÓ]PEZ DE HARO/i.test(layoutText) && /ESTADO DE CUENTA/i.test(layoutText)
}

const HEADER_RE = /Fecha\s+Transacci[oó]n.*Retiros.*Dep[oó]sitos.*Saldo/i
const END_RE = /NO EXISTEN MAS MOVIMIENTOS/i
const DATE_RE = /^(\d{4})\/(\d{2})\/(\d{2})\s+/
const AMOUNT_RE = /-?[\d,]+\.\d{2}/g

const CURRENCY_MAP = { PESOS: 'DOP', DOLARES: 'USD', DÓLARES: 'USD', EUROS: 'EUR' }

function parse(layoutText, _fileName) {
  const warnings = []
  const lines = layoutText.split('\n')

  const ibanMatch = layoutText.match(/DO\d{2}BLDH\d+/)
  const iban = ibanMatch ? ibanMatch[0] : null
  // The IBAN pads the local account number to 20 digits; BLH's own emails
  // and the account label on-screen both show it as the last 10 (e.g.
  // "DO00BLDH00000000001234567890" -> "1234567890").
  const accountNo = iban ? iban.slice(-10) : ''
  if (!accountNo) warnings.push(warn('EXTRACTION_TRUNCATED', 'no se encontró el IBAN/cuenta ("C.Estándar") en el PDF'))

  const monedaMatch = layoutText.match(/Moneda\s+([A-ZÁÉÍÓÚ]+)/i)
  const moneda = monedaMatch ? (CURRENCY_MAP[monedaMatch[1].toUpperCase()] || 'DOP') : 'DOP'

  const corteMatch = layoutText.match(/Fecha de Corte\s+(\d{4})\/(\d{2})\/(\d{2})/)
  const fechaCorte = corteMatch ? `${corteMatch[1]}-${corteMatch[2]}-${corteMatch[3]}` : null
  if (!fechaCorte) warnings.push(warn('NO_CUTOFF_DATE', 'no se encontró "Fecha de Corte" en el PDF'))

  const headerIdx = lines.findIndex(l => HEADER_RE.test(l))
  let retirosCol = null
  let depositosCol = null
  let saldoCol = null
  if (headerIdx >= 0) {
    const h = lines[headerIdx]
    retirosCol = h.search(/Retiros/i)
    depositosCol = h.search(/Dep[oó]sitos/i)
    saldoCol = h.search(/Saldo/i)
  } else {
    warnings.push(warn('EXTRACTION_TRUNCATED', 'no se encontró la fila de encabezado de la tabla (Fecha/Transacción/Retiros/Depósitos/Saldo)'))
  }

  const endIdx = lines.findIndex(l => END_RE.test(l))
  const scanFrom = headerIdx >= 0 ? headerIdx + 1 : 0
  const scanTo = endIdx >= 0 ? endIdx : lines.length

  const transactions = []
  for (let i = scanFrom; i < scanTo; i++) {
    const raw = lines[i]
    const dm = raw.match(DATE_RE)
    if (!dm) continue
    const [, yyyy, mm, dd] = dm

    const amounts = []
    let m
    const re = new RegExp(AMOUNT_RE)
    while ((m = re.exec(raw)) !== null) {
      amounts.push({ value: parseMonto(m[0]), start: m.index, end: m.index + m[0].length })
    }
    if (amounts.length === 0) continue

    // Saldo is always the last amount; a row with only one amount (e.g.
    // "BALANCE ANTERIOR") is a running-balance line, not a transaction.
    const movementToks = amounts.slice(0, -1)
    if (movementToks.length === 0) continue

    // Amounts are RIGHT-aligned within their column, so a token can start
    // well before its header label (e.g. "0.03" under "Retiros" starts
    // closer, character-wise, to "Depósitos" than to "Retiros" itself — the
    // nearest-header-start heuristic misclassified this exact case). What's
    // reliable is which column REGION the token's END falls into: a retiro
    // ends at or before where the Depósitos column begins, a depósito ends
    // at or before where Saldo begins.
    let retiro = null
    let deposito = null
    for (const tok of movementToks) {
      if (depositosCol != null && tok.end <= depositosCol) retiro = tok.value
      else if (saldoCol != null && tok.end <= saldoCol) deposito = tok.value
      else if (retirosCol != null && tok.start < retirosCol) retiro = tok.value
      else deposito = tok.value
    }

    const monto = retiro != null ? -Math.abs(retiro) : (deposito != null ? Math.abs(deposito) : null)
    if (monto === null) continue

    const descRaw = raw.slice(dm[0].length, amounts[0].start)
    const desc = normalizeConcepto(
      descRaw.replace(/\s{2,}/g, ' ').replace(/\s+\d+\s*$/, '').trim()
    )

    transactions.push({
      fecha: `${dd}/${mm}/${yyyy}`,
      fecha_us: `${mm}/${dd}/${yyyy}`,
      fecha_iso: `${yyyy}-${mm}-${dd}`,
      concepto: desc,
      monto,
      moneda,
      tarjeta_cuenta: accountNo,
      destino: '',
      total: null,
      banco: bankId('blh') || 'blh',
      tipo: deriveTipo({ monto, concepto: desc }),
    })
  }

  if (transactions.length === 0 && headerIdx >= 0) {
    warnings.push(warn('EXTRACTION_TRUNCATED', 'la tabla se encontró pero no se extrajo ninguna fila con movimiento'))
  }

  return {
    transactions,
    fechaCorte,
    bankId: bankId('blh') || 'blh',
    cardType: 'ahorro',
    cardLast4: accountNo.slice(-4),
    accountNo,
    periodo: { from: null, to: fechaCorte },
    warnings,
  }
}

module.exports = { detect, parse }
