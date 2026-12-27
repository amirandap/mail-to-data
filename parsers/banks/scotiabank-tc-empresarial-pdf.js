'use strict'
/**
 * parsers/banks/scotiabank-tc-empresarial-pdf.js
 * Parser for Scotiabank credit card ("VISA EMPRESARIAL", sent from
 * caribe.scotiabank.com) PDF statements. Also DOUBLE-BALANCE like
 * Banreservas' card: one PDF, one section "Detalle Transacciones en Pesos
 * (DOP)" and another "Detalle Transacciones en Dólares (USD)" — DIFFERENT
 * template from `scotiabank-tc-pdf.js` (AMEX/AAdvantage personal cards) and
 * from `scotiabank-empresarial-pdf.js` (the SAVINGS account, which shares
 * the "EMPRESARIAL" word but a completely different table shape).
 *
 * Row shape (pdftotext -layout; every field ends with a stray "." — an
 * artifact of the source PDF, not a typo to "fix" away):
 *   0004.  18/08/2026.  18/08/2026   CARGO COBERTURA DE SEGURO         550.00.
 *   1234.  19/08/2026.  20/08/2026   COMERCIO SINTETICO, SANTO DGO     100.00.
 *
 * ── Known gap: no confirmed sample of a CREDIT (payment) row ─────────────
 * A statement in this layout can show `TOTAL PAGOS Y CREDITOS:
 * 0.00` for both currencies — every row in it is a charge (débito). There is
 * a single "DEBITOS Y CREDITOS" column, so a credit must be marked somehow
 * (a leading "-", a "CR" suffix, parentheses — Dominican statements use all
 * three across different banks), but nothing in the sample confirms which.
 * This parser treats a bare amount as a débito (gasto) and only flips sign
 * for the conventions money.js already recognizes (a leading "-", "(1,234.56)",
 * or a trailing "CR"/"ABONO"/"PAGO" wouldn't apply since parseMonto doesn't
 * strip trailing words) — revisit the moment a real payment row shows up in
 * a future statement, rather than guess the marker now.
 */

const { bankId } = require('../../banks')
const { parseMonto } = require('../../money')
const { deriveTipo, normalizeConcepto, warn } = require('../utils/common')

function detect(layoutText) {
  return /Detalle Transacciones en (?:Pesos|D[oó]lares)/i.test(layoutText) &&
    /VISA EMPRESARIAL/i.test(layoutText) &&
    /scotiabank\.com/i.test(layoutText)
}

const CORTE_RE = /Fecha de Corte:\s*(\d{2})-(\d{2})-(\d{4})/i
const CARD_RE = /No\.\s*de Tarjeta:\s*\*+(\d{4})/i
const SECTION_RE = /Detalle Transacciones en (Pesos|D[oó]lares)/i
const END_RE = /Balance al Corte/i
// La descripción empieza y termina en no-espacio para que la regex sea lineal.
const TX_RE = /^\s*(\S+)\.\s+(\d{2}\/\d{2}\/\d{4})\.\s+(\d{2}\/\d{2}\/\d{4})\s+(?!\s)(?:(\S.*?)(?<=\S)\s+|(?<=\s{3}))(-?[\d,]+\.\d{2})\.?\s*$/

function parse(layoutText, _fileName) {
  const warnings = []

  const cm = layoutText.match(CARD_RE)
  const cardLast4 = cm ? cm[1] : ''
  if (!cardLast4) warnings.push(warn('EXTRACTION_TRUNCATED', 'no se encontró "No. de Tarjeta" en el PDF'))

  const cortem = layoutText.match(CORTE_RE)
  const fechaCorte = cortem ? `${cortem[3]}-${cortem[2]}-${cortem[1]}` : null
  if (!fechaCorte) warnings.push(warn('NO_CUTOFF_DATE', 'no se encontró "Fecha de Corte" en el PDF'))

  const lines = layoutText.split('\n')
  const transactions = []

  let currentCurrency = null
  for (const raw of lines) {
    const sm = raw.match(SECTION_RE)
    if (sm) { currentCurrency = /d[oó]lares/i.test(sm[1]) ? 'USD' : 'DOP'; continue }
    if (END_RE.test(raw)) { currentCurrency = null; continue }
    if (!currentCurrency) continue

    const tm = raw.match(TX_RE)
    if (!tm) continue
    const [, , fechaTrans, , descRaw = '', montoStr] = tm
    const [dd, mm, yyyy] = fechaTrans.split('/')
    const isoDate = `${yyyy}-${mm}-${dd}`

    const amt = parseMonto(montoStr)
    if (amt === null || amt === 0) continue
    // See docstring: no confirmed credit-row sample, so a bare positive
    // amount is treated as a charge (débito/gasto). An explicitly negative
    // amount (money.js already handles "-123.45"/parenthesized) is a credit.
    const monto = amt < 0 ? Math.abs(amt) : -amt

    const desc = normalizeConcepto(descRaw.replace(/\s{2,}/g, ' ').trim())

    transactions.push({
      fecha: `${dd}/${mm}/${yyyy}`,
      fecha_us: `${mm}/${dd}/${yyyy}`,
      fecha_iso: isoDate,
      concepto: desc,
      monto,
      moneda: currentCurrency,
      tarjeta_cuenta: cardLast4,
      destino: '',
      total: null,
      banco: bankId('Scotiabank'),
      tipo: deriveTipo({ monto, concepto: desc }),
    })
  }

  if (transactions.length === 0) {
    warnings.push(warn('EXTRACTION_TRUNCATED', 'no se extrajo ninguna transacción del estado'))
  }

  return {
    transactions,
    fechaCorte,
    bankId: bankId('Scotiabank'),
    cardType: 'credito',
    cardLast4,
    accountNo: cardLast4,
    periodo: { from: null, to: fechaCorte },
    warnings,
  }
}

module.exports = { detect, parse }
