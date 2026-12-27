'use strict'
/**
 * parsers/banks/banesco-cuenta-pdf.js
 * Parser for Banesco Banco Múltiple account statements ("Estado de Cuenta
 * Ahorros" / "Estado de Cuenta Corriente", portal "Tus Finanzas") PDFs.
 *
 * Layout (pdftotext -layout), built against sample statements of a
 * empresa (never committed, see test/README.md):
 *
 *   Tus Finanzas / Estado de Cuenta Ahorros|Corriente / Octubre 2026
 *   Información general
 *     N° de cuenta: 0000000000        Moneda: USD | EUR | DOP
 *     Cuenta regulatoria: DO58BANS…   Fecha de Corte | Fecha al corte: 31/OCT/2026
 *   Resumen de tu cuenta
 *     Balance mes anterior · Balance al corte · Débitos del mes · Créditos del mes
 *   Detalle de tus transacciones
 *     Fecha transacción | Descrip. de movimientos | Débito | Crédito | Balance
 *     dd/mm/yyyy   <description>   [US$|EUR|RD$]x,xxx.xx   …   <balance>
 *   Total transacciones en … (a row of totals, NOT a movement)
 *
 * Three things this document does that a naive parser gets wrong:
 *  - The currency label over the summary says "RD$" even on a EUR account
 *    (and "UD$" on a USD one). The only reliable currency is "Moneda: XXX" in
 *    "Información general", so that is the one read.
 *  - Each amount carries its own prefix ("US$0.04", "EUR15.00"), and a row
 *    prints ONE amount under Débito or Crédito plus the running Balance. As in
 *    the Promerica parser, the sign comes from the balance delta; the column is
 *    only a fallback and a row that needs it is flagged `signo_indeterminado`.
 *  - A statement with no movements has no "Detalle de tus transacciones" at all
 *    (real case: a brand-new current account). That is a valid statement with
 *    zero rows, not a parse failure; the summary still verifies (balances 0).
 *
 * Dates in the rows carry the year (dd/mm/yyyy), so nothing is inferred.
 */

const { bankId } = require('../../banks')
const { parseMonto } = require('../../money')
const { deriveTipo, warn, monthNumber } = require('../utils/common')

/**
 * Por estructura, no por el título: el banco imprime "Estado de Cuenta Ahorros" en unos meses y
 * "Estado de Cuenta de Ahorros" en otros (agosto 2026), y un título nuevo no debe romper la
 * detección. Lo que no cambia es "Estado de Cuenta" + "Resumen de tu cuenta". NO se exige "Detalle de tus
 * transacciones": una cuenta sin movimientos (todo en 0.00) no la imprime y sigue siendo un estado.
 */
function detect(layoutText) {
  return /Banesco/i.test(layoutText)
    && /Estado de Cuenta\b/i.test(layoutText)
    && /Resumen de tu cuenta/i.test(layoutText)
}

const AMOUNT_RE = /(?:US\$|RD\$|EUR|USD|DOP|€)?\s?-?[\d,]+\.\d{2}/g
const TX_RE = /^\s*(\d{2})\/(\d{2})\/(\d{4})\s+(.*)$/
const SUMMARY_VALUE = '(-?[\\d,]+\\.\\d{2})'

function summaryAmount(layout, label) {
  const m = layout.match(new RegExp(`${label}\\s*:\\s*${SUMMARY_VALUE}`, 'i'))
  return m ? parseMonto(m[1]) : null
}

function money(text) {
  const m = String(text || '').match(/-?[\d,]+\.\d{2}/)
  return m ? parseMonto(m[0]) : null
}

function detectCurrency(layout, warnings) {
  const m = layout.match(/Moneda\s*:\s*(DOP|USD|EUR)\b/i)
  if (m) return m[1].toUpperCase()
  warnings.push(warn('CURRENCY_ASSUMED', 'no se encontró "Moneda:" en la información general; se asumió DOP'))
  return 'DOP'
}

function parse(layoutText, _fileName) {
  const warnings = []
  const lines = layoutText.split('\n')

  const accountNo = (layoutText.match(/N[°º]\s*de\s*cuenta\s*:\s*(\d+)/i) || [])[1] || ''
  if (!accountNo) warnings.push(warn('EXTRACTION_TRUNCATED', 'no se encontró "N° de cuenta" en el PDF'))

  const corte = layoutText.match(/Fecha\s+(?:de\s+corte|al\s+corte)\s*:\s*(\d{1,2})\/([A-Za-zÁÉÍÓÚáéíóú]{3,})\/(\d{4})/i)
  const corteMonth = corte ? monthNumber(corte[2]) : null
  const fechaCorte = corte && corteMonth ? `${corte[3]}-${corteMonth}-${corte[1].padStart(2, '0')}` : null
  if (!fechaCorte) warnings.push(warn('NO_CUTOFF_DATE', 'no se encontró "Fecha de corte" en el PDF'))

  const moneda = detectCurrency(layoutText, warnings)

  const startBalance = summaryAmount(layoutText, 'Balance mes anterior')
  const finalBalance = summaryAmount(layoutText, 'Balance al corte')
  const totalDebits = summaryAmount(layoutText, 'D[eé]bitos del mes')
  const totalCredits = summaryAmount(layoutText, 'Cr[eé]ditos del mes')

  const headerIdx = lines.findIndex(l => /Detalle de tus transacciones/i.test(l))
  const colsIdx = headerIdx >= 0 ? lines.findIndex((l, i) => i > headerIdx && /D[eé]bito.*Cr[eé]dito.*Balance/i.test(l)) : -1
  const creditCol = colsIdx >= 0 ? lines[colsIdx].search(/Cr[eé]dito/i) : -1
  const endIdx = lines.findIndex((l, i) => i > headerIdx && /Total transacciones/i.test(l))

  const blocks = []
  if (colsIdx >= 0) {
    const scanTo = endIdx >= 0 ? endIdx : lines.length
    for (let i = colsIdx + 1; i < scanTo; i++) {
      const m = lines[i].match(TX_RE)
      if (m) { blocks.push({ m, raw: lines[i], extra: [] }); continue }
      // Wrapped description: indented text with no amount belongs to the previous row.
      if (blocks.length && lines[i].trim() && !(lines[i].match(AMOUNT_RE) || []).length) {
        blocks[blocks.length - 1].extra.push(lines[i].trim())
      }
    }
  }

  const transactions = []
  let prev = startBalance
  let sumCredits = 0
  let sumDebits = 0
  for (const { m, raw, extra } of blocks) {
    const [, dd, mm, yyyy] = m
    const toks = []
    const re = new RegExp(AMOUNT_RE)
    let t
    while ((t = re.exec(m[4])) !== null) toks.push({ value: money(t[0]), idx: t.index, end: t.index + t[0].length })
    if (toks.length < 2) {
      warnings.push(warn('EXTRACTION_TRUNCATED', `la fila ${dd}/${mm}/${yyyy} no trae movimiento y balance`))
      continue
    }
    const mov = toks[toks.length - 2]
    const bal = toks[toks.length - 1].value
    const movAbs = Math.abs(mov.value)

    let monto = null
    let indeterminado = false
    if (prev != null && Math.abs((bal - prev) - movAbs) < 0.005) monto = movAbs
    else if (prev != null && Math.abs((bal - prev) + movAbs) < 0.005) monto = -movAbs
    else {
      // The balance does not explain the movement: fall back to the column and flag it.
      const offset = raw.length - m[4].length
      const endCol = offset + mov.end
      monto = creditCol >= 0 && endCol > creditCol - 3 ? movAbs : -movAbs
      indeterminado = true
      warnings.push(warn('SIGN_UNDETERMINED', `el balance no cuadra en la fila ${dd}/${mm}/${yyyy} (${movAbs}); signo tomado de la columna`))
    }
    prev = bal
    if (monto > 0) sumCredits += monto; else sumDebits += -monto

    const desc = [m[4].slice(0, mov.idx), ...extra].join(' ').replace(/\s{2,}/g, ' ').trim()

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
      banco: bankId('banesco') || 'banesco',
      tipo: deriveTipo({ monto, concepto: desc }),
      ...(indeterminado ? { signo_indeterminado: true } : {}),
    })
  }

  if (finalBalance != null && prev != null && Math.abs(prev - finalBalance) > 0.005) {
    warnings.push(warn('VERIFICATION_MISMATCH', `el último balance de las filas (${prev}) no coincide con "Balance al corte" (${finalBalance})`))
  }
  if (totalCredits != null && Math.abs(sumCredits - totalCredits) > 0.005) {
    warnings.push(warn('VERIFICATION_MISMATCH', `créditos extraídos ${sumCredits.toFixed(2)} ≠ impresos ${totalCredits.toFixed(2)}`))
  }
  if (totalDebits != null && Math.abs(sumDebits - totalDebits) > 0.005) {
    warnings.push(warn('VERIFICATION_MISMATCH', `débitos extraídos ${sumDebits.toFixed(2)} ≠ impresos ${totalDebits.toFixed(2)}`))
  }

  const isCorriente = /Estado de Cuenta\s+Corriente/i.test(layoutText)
  return {
    transactions,
    fechaCorte,
    bankId: bankId('banesco') || 'banesco',
    cardType: isCorriente ? 'corriente' : 'ahorro',
    cardLast4: accountNo.slice(-4),
    accountNo,
    periodo: { from: null, to: fechaCorte },
    warnings,
  }
}

module.exports = { detect, parse }
