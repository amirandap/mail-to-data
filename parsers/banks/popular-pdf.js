'use strict'
/**
 * parsers/banks/popular-pdf.js
 * Parser for Banco Popular Dominicano credit card statements (MC / Visa).
 *
 * Detect signal: "ESTADO DE CUENTA" + "Banco Popular|MC GOLD|MC JET BLUE"
 */

const { parseMonto, round2, sumMontos } = require('../../money')
const { bankId } = require('../../banks')
const { toUsDate, deriveTipo, normalizeConcepto, warn } = require('../utils/common')
const { expandDate } = require('../utils/pdf-utils')

/**
 * Tolerance for the statement arithmetic check, in the statement's currency.
 *
 * This used to be 50.00 — fifty pesos of "acceptable" drift, which is larger
 * than most individual transactions on these statements and therefore let a
 * whole missing or double-counted line pass as OK. The statement's own totals
 * are exact to the cent; anything above a cent of rounding is a real defect.
 */
const EPSILON = 0.01

// Una línea real de `pdftotext -layout` no llega a este largo. Las regex de abajo
// hacen backtracking cúbico sobre corridas de espacios, y el texto lo manda el
// cliente, así que las líneas más largas se descartan antes de evaluarlas.
const MAX_LINE_CHARS = 500

// Layout-mode transaction line:
//   <1-4sp> DD/MM  <sp>  DD/MM  <sp>  REF  <sp>  DESCRIPTION  <sp>  AMOUNT
// La descripción empieza y termina en no-espacio para que la regex sea lineal.
const RE_MC_TXN = /^\s{1,4}(\d{2}\/\d{2})\s{3,}(\d{2}\/\d{2})\s{3,}(\S+)\s{3,}(?!\s)(?:(\S.*?)(?<=\S)\s{3,}|(?<=\s{7}))(-?[\d,]+\.\d{2})\s*$/

const DEBUG = () => Boolean(process.env.DEBUG_PARSER)

/** Returns true if the layout text looks like a Banco Popular CC statement. */
function detect(layoutText) {
  return /ESTADO DE CUENTA/i.test(layoutText) &&
    /Banco Popular|MC GOLD|MC JET BLUE/i.test(layoutText)
}

/**
 * Parse a Banco Popular PDF (layout + raw text).
 * @returns {{ transactions, fechaCorte, bankId, cardType, cardLast4, billing,
 *             verification, warnings }}
 */
function parse(layoutText, rawText, fileName) {
  const warnings = []
  const text = dropLongLines(layoutText)

  // ── card info ───────────────────────────────────────────────────────────────
  const cardMatch   = text.match(/\*{4}-\*{4}-\*{4}-(\d{4})/)
  const cardLast4   = cardMatch ? cardMatch[1] : ''
  const cardName    = (text.match(/(MC GOLD|MC JET BLUE|VISA\b[^\n]{0,80}?)(?:\s{0,80}(?:DOP|USD))?\s{0,80}\n/i) || [])[1] || ''
  const tarjeta     = `${cardName} *${cardLast4}`.trim()
  const headerChunk = text.split('\n').slice(0, 3).join(' ')
  const cardTypeCode = /\bMC\b/.test(headerChunk)   ? 'MC'
                     : /\bVISA\b/.test(headerChunk) ? 'VISA'
                     : 'TARJETA'
  // bank id, not the card label (that's `tarjeta`/cardType/cardLast4)
  const banco = bankId('Banco Popular Dominicano')

  // ── header / footer totals ──────────────────────────────────────────────────
  // Anchor to the FIRST card mask to avoid picking up USD-section values.
  const firstMaskIdx = text.indexOf('****-****-****-')
  const headerArea   = firstMaskIdx >= 0 ? text.slice(firstMaskIdx, firstMaskIdx + 300) : text
  const headerMatch  = headerArea.match(
    /([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+(\d{2}\/\d{2}\/\d{4})\s+(\d{2}\/\d{2}\/\d{4})\s+([\d,]+\.\d{2})/
  )

  // ── The cutoff date is a HARD requirement ───────────────────────────────────
  // Transaction lines print only DD/MM; the year comes from the cutoff date via
  // `expandDate`. When the positional 5-group header regex fails, `cutoffDate`
  // used to become '' and every row got a fabricated year. There is no safe
  // guess here, so the parse stops with a warning and zero rows instead of
  // emitting dates that look authoritative and are not.
  const cutoffDate = headerMatch ? headerMatch[3] : null
  const dueDate    = headerMatch ? headerMatch[4] : null

  if (!cutoffDate) {
    warnings.push(warn(
      'NO_CUTOFF_DATE',
      'No se pudo localizar el encabezado (línea de crédito / crédito disponible / fecha de corte / ' +
      'fecha límite / balance anterior) del estado. Sin fecha de corte no se puede determinar el año ' +
      'de las transacciones DD/MM, así que no se emiten filas.'
    ))
    return {
      transactions: [], fechaCorte: null, bankId: banco,
      cardType: cardTypeCode, cardLast4,
      billing: {
        fechaLimitePago: null, pagoMinimoDop: null, pagoMinimoUsd: null,
        balanceCorteDop: null, balanceCorteUsd: null,
      },
      verification: { ok: null, expected: null, actual: null, diff: null, moneda: 'DOP' },
      warnings,
    }
  }

  const fechaCorte = (() => {
    const [, d, m, y] = cutoffDate.match(/(\d{2})\/(\d{2})\/(\d{4})/)
    return `${y}-${m}-${d}`
  })()
  const fechaLimitePago = dueDate
    ? (() => { const [, d, m, y] = dueDate.match(/(\d{2})\/(\d{2})\/(\d{4})/); return `${y}-${m}-${d}` })()
    : null
  const balAnterior  = parseMonto(headerMatch[5])
  const lineaCredito = parseMonto(headerMatch[1])
  const creditoDisp  = parseMonto(headerMatch[2])

  // Preferred: BALANCE TOTAL from footer (MC Gold format)
  let balTotal = null
  const footerMatch = rawText.match(
    /BALANCE TOTAL\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})/
  )
  if (footerMatch) balTotal = parseMonto(footerMatch[4])
  // Fallback: linea_credito - credito_disponible (works for all Popular formats)
  if (balTotal === null && lineaCredito !== null && creditoDisp !== null) {
    balTotal = round2(lineaCredito - creditoDisp)
  }

  // ── parse transactions (DOP only) ───────────────────────────────────────────
  // Multi-currency statements (MC JET BLUE: DOP + USD) append a USD section.
  // Truncate at the USD section header so only DOP transactions are parsed.
  let parseText = text
  const usdSectionIdx = text.search(/^[^\S\n]*MC\b.*\bUSD[^\S\n]*$/m)
  if (usdSectionIdx > 0) parseText = text.slice(0, usdSectionIdx)

  const transactions = []
  const seen         = new Set()
  let dedupDropped   = 0
  let undatedDropped = 0

  for (const line of parseText.split('\n')) {
    const m = RE_MC_TXN.exec(line)
    if (!m) continue

    const [, , ddmmTrans, refNo, desc = '', montoStr] = m
    const monto = parseMonto(montoStr)
    if (monto === null) continue

    // expandDate returns null when it cannot resolve a year — never a guess.
    const fecha = expandDate(ddmmTrans, cutoffDate)
    if (!fecha) { undatedDropped++; continue }

    // Deduplicate: same date + ref + desc + monto.
    //
    // This is a real trade-off, not a free win: two genuinely distinct charges
    // that share date, reference, description AND amount (tolls, tips, repeat
    // purchases at the same merchant on the same day) are indistinguishable
    // from a PDF-extraction duplicate, and the second one is dropped. The count
    // is surfaced as DEDUP_DROPPED so the caller can reconcile against the
    // statement total instead of never learning that rows disappeared.
    const key = `${fecha}|${refNo}|${desc.trim()}|${monto}`
    if (seen.has(key)) { dedupDropped++; continue }
    seen.add(key)

    const concepto = normalizeConcepto(desc.trim())
    const montoFinal = -monto   // CC: positive charge → negative (expense)

    transactions.push({
      fecha,
      fecha_us:       toUsDate(fecha),
      concepto,
      monto:          montoFinal,
      moneda:         'DOP',
      tarjeta_cuenta: tarjeta,
      destino:        refNo,    // reference number (deduplication key)
      total:          null,
      tipo:           deriveTipo({ monto: montoFinal, concepto, esTarjetaCredito: true }),
      banco,
    })
  }

  if (dedupDropped) {
    warnings.push(warn(
      'DEDUP_DROPPED',
      `${dedupDropped} filas descartadas por deduplicación (misma fecha|referencia|descripción|monto). ` +
      `Cargos legítimamente idénticos el mismo día (peajes, propinas, compras repetidas) son ` +
      `indistinguibles de un duplicado de extracción y caen aquí.`
    ))
  }
  if (undatedDropped) {
    warnings.push(warn(
      'NO_CUTOFF_DATE',
      `${undatedDropped} filas descartadas: no se pudo expandir su fecha DD/MM a un año con la ` +
      `fecha de corte ${cutoffDate}`
    ))
  }

  // ── verification ────────────────────────────────────────────────────────────
  // The statement's own header/footer totals are the strongest quality signal
  // this parser has. The result is RETURNED (and any mismatch raised as a
  // warning); it used to be written to console.log and thrown away, so a
  // statement that did not add up was persisted looking exactly like one that
  // did. The amounts are also no longer logged: they are financial data and the
  // log aggregator keeps them far longer than this service keeps anything.
  const verification = { ok: null, expected: null, actual: null, diff: null, moneda: 'DOP' }

  if (balAnterior !== null && balTotal !== null) {
    // sumMontos() adds in integer cents; `reduce((s,t) => s + t.monto, 0)` over
    // hundreds of two-decimal values accumulates float error of its own, which
    // is part of why a 50.00 epsilon ever seemed necessary.
    const txSum    = sumMontos(transactions.map(t => t.monto))
    const computed = round2(balAnterior + txSum)
    const diff     = round2(Math.abs(computed - balTotal))

    verification.expected = computed
    verification.actual   = balTotal
    verification.diff     = diff
    verification.ok       = diff <= EPSILON

    if (!verification.ok) {
      warnings.push(warn(
        'VERIFICATION_MISMATCH',
        `anterior(${balAnterior})+txSum(${txSum})=${computed} != balance_total(${balTotal}), diff=${diff}`
      ))
    }
    if (DEBUG()) console.log(`[popular-pdf] DOP verification ok=${verification.ok}`)
  } else {
    warnings.push(warn(
      'VERIFICATION_MISMATCH',
      'No se pudieron extraer los totales de encabezado/pie del estado, así que las transacciones ' +
      'no pudieron verificarse contra el balance declarado'
    ))
    if (DEBUG()) console.log('[popular-pdf] verification skipped: totals unavailable')
  }

  const billing = {
    fechaLimitePago,
    pagoMinimoDop: footerMatch ? parseMonto(footerMatch[2]) : null,
    pagoMinimoUsd: null,
    balanceCorteDop: balTotal,
    balanceCorteUsd: null,   // USD section not parsed yet
  }

  return {
    transactions, fechaCorte, bankId: banco,
    cardType: cardTypeCode, cardLast4, billing,
    verification, warnings,
  }
}

function dropLongLines(text) {
  return text.split('\n').map(line => (line.length > MAX_LINE_CHARS ? '' : line)).join('\n')
}

module.exports = { detect, parse }
