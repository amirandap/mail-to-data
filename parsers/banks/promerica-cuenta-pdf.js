'use strict'
/**
 * parsers/banks/promerica-cuenta-pdf.js
 * Parser for Banco Promerica account statements ("CUENTA CORRIENTE CORPORATIVA
 * PESOS RD$", "CUENTA DE AHORRO CORPORATIVA MAS FUTURO EUROS US$") PDFs.
 *
 * Layout (pdftotext -layout), built against sample statements of a
 * empresa (never committed, see test/README.md):
 *
 *   BANCO PROMERICA / Estado de Cuenta Al: 30 de Septiembre del 2026
 *   <PRODUCT TITLE WITH CURRENCY>
 *   RESUMEN DE LA CUENTA NO. 00000000000     (the IBAN ends with the same digits)
 *   BALANCE MES ANTERIOR dd/mm/yyyy  0.00 · Total Depósitos (n) · Total Otros Créditos (n)
 *   · Total Cheques (n) · Total Retiros (n) · Total Otros Débitos (n) · BALANCE FINAL
 *   TRANSACCIONES DEL CORTE
 *   Fecha | Número de documento | Descripción | Débito | Crédito | Balance
 *   dd/mm   <doc>   <description…>  <movement>  <balance>
 *
 * Why the sign comes from the BALANCE and not from the column: a movement row
 * prints ONE amount under Débito or Crédito plus the running Balance, and the
 * x-offset of a right-aligned amount is the fragile part (see the BLH parser).
 * The balance delta is arithmetic: balance - previous balance = +movement
 * (credit) or -movement (debit). The column is only a fallback, and a row that
 * needs it is flagged `signo_indeterminado`.
 *
 * Dates carry no year ("10/09"); it comes from the cutoff date, and a month
 * later than the cutoff month belongs to the previous year.
 *
 * Currency is the one thing the document does not state cleanly: the product
 * title says "PESOS RD$", or "... EUROS US$" (euros AND a dollar sign in the
 * same label). Pesos → DOP; US$ alone → USD; EUROS → EUR, and when EUROS and
 * US$ appear together it is returned as EUR with a CURRENCY_ASSUMED warning so
 * a person confirms it: posting to the wrong currency's journal is worse than
 * asking.
 */

const { bankId } = require('../../banks')
const { parseMonto } = require('../../money')
const { deriveTipo, warn, monthNumber } = require('../utils/common')

function detect(layoutText) {
  return /BANCO PROMERICA/i.test(layoutText)
    && /Estado de Cuenta Al:/i.test(layoutText)
    && /TRANSACCIONES DEL CORTE/i.test(layoutText)
}

const AMOUNT_RE = /-?[\d,]+\.\d{2}/g
const TX_RE = /^\s*(\d{2})\/(\d{2})\s+(\d+)\s+(.*)$/
const END_RE = /FIN TRANSACCIONES DEL CORTE/i

function money(text) {
  const m = String(text || '').match(/-?[\d,]+\.\d{2}/)
  return m ? parseMonto(m[0]) : null
}

function summaryAmount(layout, label) {
  const m = layout.match(new RegExp(`${label}[^\\n]*?(-?[\\d,]+\\.\\d{2})`, 'i'))
  return m ? parseMonto(m[1]) : null
}

function detectCurrency(layout, warnings) {
  const title = layout.split('\n').find(l => /CUENTA\s+(CORRIENTE|DE AHORRO|AHORRO)/i.test(l)) || ''
  const pesos = /PESOS|RD\$/i.test(title)
  const euros = /EUROS?/i.test(title)
  const dollars = /US\$|D[OÓ]LARES/i.test(title)
  if (pesos) return 'DOP'
  if (euros && dollars) {
    warnings.push(warn('CURRENCY_ASSUMED', `el producto dice "${title.trim()}": EUROS y US$ a la vez; se asumió EUR, confirmar la moneda de la cuenta`))
    return 'EUR'
  }
  if (euros) return 'EUR'
  if (dollars) return 'USD'
  warnings.push(warn('CURRENCY_ASSUMED', 'no se encontró la moneda en el título del producto; se asumió DOP'))
  return 'DOP'
}

function parse(layoutText, _fileName) {
  const warnings = []
  const lines = layoutText.split('\n')

  const accountNo = (layoutText.match(/RESUMEN DE LA CUENTA NO\.\s*(\d+)/i) || [])[1] || ''
  if (!accountNo) warnings.push(warn('EXTRACTION_TRUNCATED', 'no se encontró "RESUMEN DE LA CUENTA NO." en el PDF'))

  const corte = layoutText.match(/Estado de Cuenta Al:\s*(\d{1,2})\s+de\s+([A-Za-zÁÉÍÓÚáéíóú]+)\s+del\s+(\d{4})/i)
  const corteMonth = corte ? monthNumber(corte[2]) : null
  const fechaCorte = corte && corteMonth ? `${corte[3]}-${corteMonth}-${corte[1].padStart(2, '0')}` : null
  if (!fechaCorte) warnings.push(warn('NO_CUTOFF_DATE', 'no se encontró "Estado de Cuenta Al:" en el PDF'))

  const moneda = detectCurrency(layoutText, warnings)

  const startBalance = summaryAmount(layoutText, 'BALANCE MES ANTERIOR')
  const finalBalance = summaryAmount(layoutText, 'BALANCE FINAL')
  const totalCredits = ['Total Dep[oó]sitos', 'Total Otros Cr[eé]ditos']
    .map(l => summaryAmount(layoutText, l)).reduce((a, b) => a + (b || 0), 0)
  const totalDebits = ['Total Cheques', 'Total Retiros', 'Total Otros D[eé]bitos']
    .map(l => summaryAmount(layoutText, l)).reduce((a, b) => a + (b || 0), 0)

  const headerIdx = lines.findIndex(l => /TRANSACCIONES DEL CORTE/i.test(l))
  const headerCols = lines.slice(headerIdx + 1, headerIdx + 4).find(l => /D[eé]bito.*Cr[eé]dito.*Balance/i.test(l)) || ''
  const creditCol = headerCols.search(/Cr[eé]dito/i)
  const endIdx = lines.findIndex(l => END_RE.test(l))
  const scanFrom = headerIdx >= 0 ? headerIdx + 1 : 0
  const scanTo = endIdx >= 0 ? endIdx : lines.length

  const blocks = []
  for (let i = scanFrom; i < scanTo; i++) {
    const m = lines[i].match(TX_RE)
    if (m) { blocks.push({ m, raw: lines[i], extra: [] }); continue }
    // Wrapped description: indented text with no amount belongs to the previous row.
    if (blocks.length && lines[i].trim() && !/Fecha\s+N[uú]mero/i.test(lines[i]) && !/^\s*Trans\.\s/i.test(lines[i])
        && !(lines[i].match(AMOUNT_RE) || []).length) {
      blocks[blocks.length - 1].extra.push(lines[i].trim())
    }
  }

  const transactions = []
  let prev = startBalance
  let sumCredits = 0
  let sumDebits = 0
  for (const { m, raw, extra } of blocks) {
    const [, dd, mm] = m
    const toks = []
    const re = new RegExp(AMOUNT_RE)
    let t
    while ((t = re.exec(m[4])) !== null) toks.push({ value: parseMonto(t[0]), idx: t.index, end: t.index + t[0].length })
    if (toks.length < 2) {
      warnings.push(warn('EXTRACTION_TRUNCATED', `la fila ${dd}/${mm} no trae movimiento y balance`))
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
      warnings.push(warn('SIGN_UNDETERMINED', `el balance no cuadra en la fila ${dd}/${mm} (${movAbs}); signo tomado de la columna`))
    }
    prev = bal
    if (monto > 0) sumCredits += monto; else sumDebits += -monto

    const year = corte
      ? (Number(mm) > Number(corteMonth) ? Number(corte[3]) - 1 : Number(corte[3]))
      : null
    const yyyy = year == null ? '' : String(year)
    const desc = [m[4].slice(0, toks[toks.length - 2].idx), ...extra].join(' ').replace(/\s{2,}/g, ' ').trim()

    transactions.push({
      fecha: `${dd}/${mm}/${yyyy}`,
      fecha_us: `${mm}/${dd}/${yyyy}`,
      fecha_iso: yyyy ? `${yyyy}-${mm}-${dd}` : null,
      concepto: desc,
      monto,
      moneda,
      tarjeta_cuenta: accountNo,
      destino: '',
      total: null,
      banco: bankId('promerica') || 'promerica',
      tipo: deriveTipo({ monto, concepto: desc }),
      ...(indeterminado ? { signo_indeterminado: true } : {}),
    })
  }

  if (finalBalance != null && prev != null && Math.abs(prev - finalBalance) > 0.005) {
    warnings.push(warn('VERIFICATION_MISMATCH', `el último balance de las filas (${prev}) no coincide con BALANCE FINAL (${finalBalance})`))
  }
  if (totalCredits && Math.abs(sumCredits - totalCredits) > 0.005) {
    warnings.push(warn('VERIFICATION_MISMATCH', `créditos extraídos ${sumCredits.toFixed(2)} ≠ impresos ${totalCredits.toFixed(2)}`))
  }
  if (totalDebits && Math.abs(sumDebits - totalDebits) > 0.005) {
    warnings.push(warn('VERIFICATION_MISMATCH', `débitos extraídos ${sumDebits.toFixed(2)} ≠ impresos ${totalDebits.toFixed(2)}`))
  }

  const isCorriente = /CUENTA\s+CORRIENTE/i.test(layoutText)
  return {
    transactions,
    fechaCorte,
    bankId: bankId('promerica') || 'promerica',
    cardType: isCorriente ? 'corriente' : 'ahorro',
    cardLast4: accountNo.slice(-4),
    accountNo,
    periodo: { from: null, to: fechaCorte },
    warnings,
  }
}

module.exports = { detect, parse }
