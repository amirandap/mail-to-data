'use strict'
/**
 * parsers/banks/scotiabank-pdf.js
 * Parser for Scotiabank credit card statements (AmEx and Visa).
 *
 * Detect signal: "Estado de cuenta de:" + "Scotiabank|American Express|AMEX|Visa"
 */

const { parseMonto, round2, sumMontos } = require('../../money')
const { bankId } = require('../../banks')
const { toUsDate, deriveTipo, normalizeConcepto, warn } = require('../utils/common')
const config = require('../../config')

/**
 * Tolerance for the statement arithmetic check, in the statement's currency.
 *
 * This used to be 50.00 — fifty pesos of "acceptable" drift, larger than most
 * individual transactions on these statements, so a whole missing or
 * double-counted line passed as OK. The statement's own totals are exact to the
 * cent; anything above a cent of rounding is a real defect.
 */
const EPSILON = 0.01

const DEBUG = () => Boolean(process.env.DEBUG_PARSER)

// Layout-mode transaction line:
//   <indent>  CARD.  DD/MM/YYYY.  DD/MM/YYYY  DESCRIPTION               AMOUNT.
// La descripción empieza y termina en no-espacio para que la regex sea lineal:
// un `(.+?)\s{3,}` compite con los espacios vecinos y hace backtracking sobre
// texto que manda el cliente. Sin descripción (fila partida) exige 6 espacios.
const RE_SCOTIA_TXN = /^\s{5,}(\d{4})\.?\s{2,}(\d{2}\/\d{2}\/\d{4})\.?\s{2,}(\d{2}\/\d{2}\/\d{4})\s{2,}(?!\s)(?:(\S.*?)(?<=\S)\s{3,}|(?<=\s{6}))(-?[\d,]+\.\d{2})\.?\s*$/

/** Returns true if the layout text looks like a Scotiabank statement. */
function detect(layoutText) {
  return /Estado de cuenta de:/i.test(layoutText) &&
    /Scotiabank|American Express|AMEX|Visa\s/i.test(layoutText)
}

/**
 * Parse a Scotiabank PDF (layout-mode text).
 * @returns {{ transactions, fechaCorte, bankId, cardType, cardLast4 }}
 */
function parse(text, fileName) {
  const warnings = []

  // ── fecha de corte + fecha límite de pago ────────────────────────────────────
  const corteMatch = text.match(/Fecha de Corte:\s*(\d{2})-(\d{2})-(\d{4})/i)
  const fechaCorte = corteMatch ? `${corteMatch[3]}-${corteMatch[2]}-${corteMatch[1]}` : null

  const limiteMatch = text.match(/Fecha l[ií]mite de pago:\s*(\d{2})-(\d{2})-(\d{4})/i)
  const fechaLimitePago = limiteMatch ? `${limiteMatch[3]}-${limiteMatch[2]}-${limiteMatch[1]}` : null

  // ── card / account info ─────────────────────────────────────────────────────
  const acctMatch   = text.match(/- (\d{4}) - (\d{9,}) -/)
  const accountNo   = acctMatch ? acctMatch[2] : ''
  const cardTypeRaw = (text.match(/^[^\S\n]+(American Express|Visa)[^\S\n]*$/m) || [])[1] || ''
  const cardTypeCode = cardTypeRaw === 'American Express' ? 'AMEX'
                     : cardTypeRaw === 'Visa'             ? 'VISA'
                     : 'TARJETA'
  const last4Match = text.match(/No\.\s*de\s*Tarjeta:[\s\S]{0,40}\*(\d{4})/)
  const cardLast4  = last4Match ? last4Match[1] : (acctMatch ? acctMatch[1] : '')
  // bank id, not the card label (that's `tarjeta`/cardTypeCode/cardLast4)
  const banco      = bankId('Scotiabank')
  const tarjeta    = accountNo || cardLast4

  // ── Resumen de Cuenta totals ────────────────────────────────────────────────
  const resum = {
    DOP: { anterior: null, compras: null, intereses: null, pagos: null, corte: null },
    USD: { anterior: null, compras: null, intereses: null, pagos: null, corte: null },
  }
  for (const [, moneda, rest] of text.matchAll(/^[^\S\n]+(DOP|USD)\s+(?!\s)([\d,.\- ]+)/gm)) {
    const nums = [...rest.matchAll(/-?[\d,]+\.\d{2}/g)].map(m => parseMonto(m[0]))
    if (nums.length >= 6 && !resum[moneda].anterior) {
      resum[moneda] = { anterior: nums[0], compras: nums[1], intereses: nums[2], pagos: nums[3], corte: nums[5] }
    }
  }

  // ── MONEDA LIMITE BALANCE PAGO MINIMO header ──────────────────────────────
  // Matches: "DOP  100,000.00  21,500.00  1,075.00"
  const billing = {
    fechaLimitePago,
    pagoMinimoDop: null, pagoMinimoUsd: null,
    balanceCorteDop: null, balanceCorteUsd: null,
    totalPagosDop: resum.DOP.pagos !== null ? Math.abs(resum.DOP.pagos) : null,
    totalPagosUsd: resum.USD.pagos !== null ? Math.abs(resum.USD.pagos) : null,
  }
  const reSummary = /^[^\S\n]+(DOP|USD)\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})[^\S\n]*$/gm
  for (const [, mon, , bal, pmin] of text.matchAll(reSummary)) {
    const balVal  = parseMonto(bal)
    const pminVal = parseMonto(pmin)
    if (mon === 'DOP') { billing.balanceCorteDop = balVal; billing.pagoMinimoDop = pminVal }
    if (mon === 'USD') { billing.balanceCorteUsd = balVal; billing.pagoMinimoUsd = pminVal }
  }

  // ── parse transactions ──────────────────────────────────────────────────────
  // Some transaction rows span two PDF lines: the description appears on the
  // line BEFORE the card number + dates + amount line (which has empty desc).
  // Example:
  //   "     CARGO A SU TARJETA INTERNET -****0000 PAGO A GCS"   ← desc line
  //   "     0000.  11/03/2024.  11/03/2024              12,000.00."  ← data line
  // We track the last visible description from non-matching lines and use it
  // when the matched line's description is empty.
  // PDF headers/footers repeat the account holder's name as noise near section
  // titles. There's no generic way to detect "a person's name" in free text, so
  // this is opt-in per deployment: set PDF_STATEMENT_HOLDER_NAME to the name as
  // it appears on your statements (e.g. "JOHN DOE") to filter it out too.
  const holderName = (config.PDF_STATEMENT_HOLDER_NAME || '').trim()
  const RE_SECTION_HEADER = new RegExp(
    [
      'Detalle Transacc', 'Tasa de Inter', 'NO\\. TARJETA', 'FECHA DE', 'DETALLE DE',
      'DEBITOS Y', 'P[aá]gina \\d', 'Scotiabank', 'www\\.', 'RNC ', 'Estado de cuenta',
      'Fecha de Corte', 'Fecha l[ií]mite', 'DOP\\s+', 'USD\\s+', 'MONEDA', 'LIMITE',
      'BALANCE', 'PAGO M[IÍ]N',
      ...(holderName ? [holderName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')] : []),
    ].join('|'),
    'i'
  )

  const lines = text.split('\n')
  // `moneda` starts as an ASSUMPTION, not a fact: it is only established once a
  // "Detalle Transacciones en Pesos/Dólares" section header is seen. Without
  // that header a USD statement's rows were labelled DOP and then summed
  // against the peso totals — the mismatch was real money, invisible.
  let moneda = 'DOP'
  let monedaExplicita = false
  let asumidas = 0
  let pendingDesc = null
  let pendingRefCapture = false  // true when last tx was GCS and we expect a ref number next
  const transactions = []

  for (const line of lines) {
    if (/Detalle Transacciones en Pesos/.test(line))      { moneda = 'DOP'; monedaExplicita = true }
    if (/Detalle Transacciones en D[oó]lares/.test(line)) { moneda = 'USD'; monedaExplicita = true }

    const m = RE_SCOTIA_TXN.exec(line)
    if (!m) {
      const txt = line.trim()

      // If the last transaction was a "PAGO A" split-line, the next visible text
      // line is the payee/reference: either just digits ("8095550100") or
      // "GCS 8095550100".  Append it to complete the concepto.
      const refMatch = txt.match(/^(?:GCS\s+)?(\d{6,12})$/)
      if (pendingRefCapture && refMatch) {
        const last = transactions[transactions.length - 1]
        if (last) {
          const refNum = refMatch[1]
          // Ensure "GCS" is in the concepto, then append [refNum]
          last.concepto = last.concepto.replace(/PAGO A\s*$/i, 'PAGO A GCS') + ' [' + refNum + ']'
          last.destino  = last.concepto
        }
        pendingRefCapture = false
        continue
      }
      pendingRefCapture = false

      // Save description text from lines that don't match the transaction regex.
      // These precede split-line transactions that have no inline description.
      // Exclude section headers, pure-numeric reference numbers, and blank lines.
      if (txt && /[A-Za-z]/.test(txt) && !RE_SECTION_HEADER.test(txt)) {
        pendingDesc = txt
      }
      continue
    }

    const [, , fechaTrans, , desc = '', montoStr] = m
    const monto = parseMonto(montoStr)
    if (monto === null) { pendingDesc = null; pendingRefCapture = false; continue }

    // Use inline description; fall back to pendingDesc for split-line rows.
    // Clean up known PDF-extraction artifacts (e.g. "USRDT" prefix from
    // some AMEX statement page layouts where two text boxes overlap).
    const rawConcepto = desc.trim() || pendingDesc || null
    const concepto    = rawConcepto ? rawConcepto.replace(/^USRDT\s*/i, '').trim() || null : null
    pendingDesc = null  // consume once used (or after any match)

    // After a split-line transaction whose description ends with "PAGO A" (or
    // already contains "PAGO A GCS"), the very next text line is the payee +
    // numeric reference (e.g. "GCS 8095550100" or bare "8095550100").
    pendingRefCapture = !desc.trim() && concepto != null &&
      (/PAGO A GCS/i.test(concepto) || /PAGO A\s*$/i.test(concepto))

    if (!monedaExplicita) asumidas++
    const conceptoNorm = normalizeConcepto(concepto)
    const montoFinal   = -monto  // CC: positive charge → negative (expense); payment → positive (transfer)

    transactions.push({
      fecha:          fechaTrans,
      fecha_us:       toUsDate(fechaTrans),
      concepto:       conceptoNorm,
      monto:          montoFinal,
      moneda,
      ...(monedaExplicita ? {} : { moneda_asumida: true }),
      tarjeta_cuenta: tarjeta,
      destino:        conceptoNorm,
      total:          null,
      tipo:           deriveTipo({ monto: montoFinal, concepto: conceptoNorm, esTarjetaCredito: true }),
      banco,
    })
  }

  if (asumidas) {
    warnings.push(warn(
      'CURRENCY_ASSUMED',
      `${asumidas} de ${transactions.length} transacciones se etiquetaron DOP por defecto: no se ` +
      `encontró ningún encabezado "Detalle Transacciones en Pesos/Dólares" antes de ellas, así que ` +
      `la moneda no está confirmada`
    ))
  }

  // ── verification ────────────────────────────────────────────────────────────
  // The "Resumen de Cuenta" block is the statement's own arithmetic: it is the
  // strongest quality signal available, and it used to be written to
  // console.log and discarded, so a statement that did not add up was returned
  // looking exactly like one that did. Now every check is RETURNED in
  // `verification` and any failure is raised in `warnings`. The amounts are no
  // longer logged either — they are financial data, and the log aggregator
  // retains them far longer than this service retains anything.
  const verification = []

  for (const mon of ['DOP', 'USD']) {
    const r = resum[mon]
    if (r.corte === null || r.anterior === null) continue

    // sumMontos() adds in integer cents; `reduce((s,t) => s + t.monto, 0)` over
    // hundreds of two-decimal values accumulates float error of its own, which
    // is part of why a 50.00 epsilon ever looked necessary.
    const txSum    = sumMontos(transactions.filter(t => t.moneda === mon).map(t => t.monto))
    const expected = round2(r.anterior + r.compras + r.intereses + r.pagos)
    const diff     = round2(Math.abs(expected - r.corte))

    const v = { moneda: mon, ok: diff <= EPSILON, expected, actual: r.corte, diff }

    if (!v.ok) {
      warnings.push(warn(
        'VERIFICATION_MISMATCH',
        `Resumen ${mon}: anterior(${r.anterior})+compras(${r.compras})+int(${r.intereses})+` +
        `pagos(${r.pagos})=${expected} != balance_corte(${r.corte}), diff=${diff}`
      ))
    } else {
      // The statement's own totals agree — now check that what WE parsed adds
      // up to the same net movement. A mismatch here means rows were missed or
      // duplicated by this parser, not by the bank.
      const expectedNet = round2(r.compras + r.intereses + r.pagos)
      const diffParsed  = round2(Math.abs(txSum - expectedNet))
      v.parsedSum      = txSum
      v.expectedNet    = expectedNet
      v.parsedDiff     = diffParsed
      v.parsedOk       = diffParsed <= EPSILON
      if (!v.parsedOk) {
        warnings.push(warn(
          'VERIFICATION_MISMATCH',
          `${mon}: suma de transacciones parseadas(${txSum}) != movimiento neto declarado` +
          `(${expectedNet}), diff=${diffParsed}`
        ))
      }
    }

    verification.push(v)
    if (DEBUG()) console.log(`[scotiabank-pdf] ${mon} verification ok=${v.ok} parsedOk=${v.parsedOk ?? 'n/a'}`)
  }

  return {
    transactions, fechaCorte, bankId: banco,
    cardType: cardTypeCode, cardLast4, billing,
    verification, warnings,
  }
}

module.exports = { detect, parse }
