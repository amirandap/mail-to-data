'use strict'
/**
 * parsers/banks/scotiabank-empresarial-pdf.js
 * Parser for Scotiabank BUSINESS savings account PDF statements — "CUENTA
 * ALTO RENDIMIENTO EMPRESARIAL" (DOP/USD) and "CUENTA DE AHORRO PEQUEÑA
 * EMPRESA" (EUR). A DIFFERENT product line from `scotiabank-ahorro-pdf.js`
 * (personal "CUENTA DE AHORRO SCOTIAMAX"), with its own layout, even though
 * both share the bank, several field labels, and the DDMMM-without-year date
 * format — see the note below on why this is a separate engine rather than
 * an extension of that one.
 *
 * ── Layout ──────────────────────────────────────────────────────────────
 * Table header: "Fecha de la transacción | Descripción | Cantidad (CRÉDITO |
 * DÉBITO) | Balance". Each movement line carries its amount with an explicit
 * trailing sign ("$ 11,111.00 +" / "$ 11,111.00 -", € for the EUR product),
 * exactly like Scotiamax's "RD$X,XXX.XX +/-" — which conveniently means the
 * running Balance column (printed with NO trailing sign) never matches the
 * signed-amount regex and doesn't need to be located/excluded by position.
 * Transactions still follow the same two shapes Scotiamax's anchors do:
 *   Type A: date + description + signed amount on the same line
 *   Type B: date + signed amount only, description on adjoining lines
 * (see `extractTxLines`/the anchor loop below — ported near-verbatim from
 * `scotiabank-ahorro-pdf.js`, because the anchor grouping problem is
 * identical; only the amount currency symbol, the watermark shape and the
 * detect() marker differ).
 *
 * ── Why a separate engine instead of reusing scotiabank-ahorro-pdf.js ─────
 * The product name in the detect() marker is different ("ALTO RENDIMIENTO
 * EMPRESARIAL" / "AHORRO PEQUEÑA EMPRESA" vs "AHORRO SCOTIAMAX"), so is the
 * balance-column marker ("CRÉDITO"/"DÉBITO" sub-header vs none), and the
 * vertical watermark spells a DIFFERENT word per product/currency (down the
 * left margin: "CUENTAALTORENDIMIENTOEMPRESARIALUSD" fragments for the USD
 * product, "CUENTADEAHORROPEQUEÑAEMPRESAEUR" for EUR) — a fixed fragment
 * list like Scotiamax's would need a new list per currency and silently miss
 * one. Instead of hardcoding fragments, watermark lines are recognized
 * STRUCTURALLY: a short (1-4 char) run of uppercase letters at the very
 * start of the line, followed by 2+ spaces before real content — verified
 * against sample statements this was built against to not collide with
 * genuine transaction text (e.g. "TRF A: 5555" and "DEB. IMPUESTO" survive
 * intact because neither has 2+ spaces after an initial short uppercase
 * run). A lone trailing digit on the far right (the account number spelled
 * vertically down the right margin) is stripped the same way.
 */

const { bankId } = require('../../banks')
const { parseMonto } = require('../../money')
const { MONTHS_ES_ABBR, yearInPeriod, isDateInPeriod, deriveTipo, normalizeConcepto, warn } = require('../utils/common')

function detect(layoutText) {
  return /CUENTA (?:ALTO RENDIMIENTO EMPRESARIAL|DE AHORRO PEQUE[ÑN]A EMPRESA)/i.test(layoutText) &&
    /Transacciones\(retiros y dep[oó]sitos\)/i.test(layoutText)
}

function parseScotiaDate(dateStr, yearResolver) {
  const m = String(dateStr || '').match(/^(\d{1,2})([A-Z]{3})(\d{2})?$/)
  if (!m) return null
  const dd = m[1].padStart(2, '0')
  const mm = MONTHS_ES_ABBR[m[2]]
  if (!mm) return null
  const yyyy = m[3] ? (2000 + parseInt(m[3], 10)) : yearResolver(mm)
  if (!yyyy) return null
  return `${yyyy}-${mm}-${dd}`
}

// A leading 1-4 uppercase-letter fragment followed by 2+ spaces is watermark,
// never real content — Spanish transaction text never opens a line that way
// (short connector words like "A"/"DE"/"TRF" are followed by a single space
// before the next word, not a column gap).
const WMARK_LEFT  = /^[A-ZÀ-Ý]{1,4}\s{2,}/
const WMARK_RIGHT = /\s+\d\s*$/
const WMARK_ONLY  = /^\s*[A-ZÀ-Ý]{1,4}\s*$/

const SKIP_RE = [
  /Fecha de la\b/i, /\btransacci[oó]n\b/i, /Descripci[oó]n/i, /\bCantidad\b/i,
  // REGRESIÓN: /D[ÉE]BITO/i (con la É opcional) también matcheaba filas reales
  // como "DEBITO SCOTIADIRECT" (sin tilde) — el banco SÍ usa esa palabra sin
  // acento en descripciones de transacción, así que la alternancia [ÉE] las
  // descartaba enteras junto con el encabezado real "CRÉDITO DÉBITO" (que
  // siempre imprime con tilde). Exigir la tilde separa las dos cosas: 4 de 35
  // transacciones de un estado real se perdían así, en silencio.
  /CRÉDITO/i, /DÉBITO/i, /Page \d+ of \d+/i, /Su CUENTA/i,
  /Telescotia/i, /scotiabank\.com/i, /Resumen de la cuenta/i,
  /^\s*\d{9,}\s*$/,
]

function extractTxLines(layoutText) {
  const lines = layoutText.split('\n')
  const out = []
  let inTx = false

  for (const raw of lines) {
    if (/Transacciones\(retiros y dep[oó]sitos\)/i.test(raw)) { inTx = true; continue }
    if (inTx && /Balance Final/i.test(raw)) break
    if (inTx && /DETALLES DEL CARGO/i.test(raw)) break
    if (!inTx) continue

    if (WMARK_ONLY.test(raw)) continue
    if (SKIP_RE.some(re => re.test(raw))) continue

    let l = raw.replace(WMARK_RIGHT, '').trimEnd()
    const lm = l.match(WMARK_LEFT)
    if (lm) l = '      ' + l.slice(lm[0].length)

    if (WMARK_ONLY.test(l)) continue
    if (l.trim()) out.push(l)
  }
  return joinWrappedAmounts(out)
}

// A large amount ("1,111,111.00") is too wide for the layout's column and
// wraps onto its OWN line — the anchor line ends in a bare currency+sign
// ("RD$ -") with no digits before it, and the digits land 1-2 lines below,
// sometimes with the wrapped BALANCE value (an unsigned "RD$ 22,222.22")
// interposed between the two. Without this, `extractAmounts` finds nothing
// on the anchor line (the sign never touches a digit), so the whole row
// silently drops — observed in this layout: large-amount rows
// went missing without a warning.
const RE_BARE_SIGN = /((?:RD\$|US\$|\$|€))\s*([+-])\s*$/
const RE_BARE_NUMBER = /^\s*[\d,]+\.\d{2}\s*$/

function joinWrappedAmounts(lines) {
  const out = []
  const consumed = new Set()
  for (let i = 0; i < lines.length; i++) {
    if (consumed.has(i)) continue
    const m = lines[i].match(RE_BARE_SIGN)
    if (!m) { out.push(lines[i]); continue }
    // Look ahead a few lines for the wrapped digits (skipping a wrapped
    // unsigned balance line, which has no sign and isn't the amount).
    let joined = lines[i]
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
      if (RE_BARE_NUMBER.test(lines[j])) {
        joined = lines[i].replace(RE_BARE_SIGN, `${m[1]} ${lines[j].trim()} ${m[2]}`)
        consumed.add(j)
        break
      }
    }
    out.push(joined)
  }
  return out
}

const RE_AMT_SRC = String.raw`(?:RD\$|US\$|\$|€)\s*(-?[\d,]+\.\d{2})\s*([+-])`
const RE_DATE    = /^\s*(\d{2}[A-Z]{3})\s/

function extractAmounts(line) {
  const out = []
  for (const m of line.matchAll(new RegExp(RE_AMT_SRC, 'g'))) {
    out.push({ value: parseMonto(m[1]), sign: m[2] })
  }
  return out
}

function stripAmountsAndDate(line) {
  return line
    .replace(new RegExp(RE_AMT_SRC, 'g'), '')
    .replace(/(?:RD\$|US\$|\$|€)\s*-?[\d,]+\.\d{2}/g, '')  // unsigned balance amounts
    .replace(/^\s*\d{2}[A-Z]{3}\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * @returns {{transactions, fechaCorte, bankId, cardType, cardLast4, accountNo,
 *            periodo, warnings}}
 */
function parse(layoutText, fileName) {
  const warnings = []

  const pm = layoutText.match(/Periodo de Estado:\s*(\d{1,2})([A-Z]{3})(\d{2})\s+a\s+(\d{1,2})([A-Z]{3})(\d{2})/i)
  let periodoFrom = null, periodoTo = null
  if (pm) {
    const yf = 2000 + parseInt(pm[3], 10)
    const yt = 2000 + parseInt(pm[6], 10)
    const mf = MONTHS_ES_ABBR[pm[2].toUpperCase()]
    const mt = MONTHS_ES_ABBR[pm[5].toUpperCase()]
    periodoFrom = mf ? `${yf}-${mf}-${pm[1].padStart(2, '0')}` : null
    periodoTo   = mt ? `${yt}-${mt}-${pm[4].padStart(2, '0')}` : null
  }

  const yearResolver = mm => yearInPeriod(mm, periodoFrom, periodoTo)

  if (!periodoFrom || !periodoTo) {
    warnings.push(warn(
      'NO_CUTOFF_DATE',
      'No se pudo leer "Periodo de Estado" del PDF; sin el período no se puede inferir el año de las fechas DDMMM y no se emiten transacciones'
    ))
  }

  const fnm = String(fileName || '').match(/(\d{4})(\d{2})(\d{2})[-.]/)
  const fechaCorte = periodoTo || (fnm ? `${fnm[1]}-${fnm[2]}-${fnm[3]}` : null)

  const am = layoutText.match(/N[úu]mero de cuenta:\s*(\d{9,})/)
  const accountNo = am ? am[1] : ''

  const monedaMatch = layoutText.match(/CUENTA (?:ALTO RENDIMIENTO EMPRESARIAL|DE AHORRO PEQUE[ÑN]A EMPRESA)[A-ZÀ-Ý\s]*?\b(DOP|USD|EUR)\b/i)
  const moneda = monedaMatch ? monedaMatch[1].toUpperCase() : 'DOP'

  const txLines = extractTxLines(layoutText)
  const transactions = []

  const tagged = txLines.map(l => ({
    date: (l.match(RE_DATE) || [])[1] || null,
    amounts: extractAmounts(l),
    desc: stripAmountsAndDate(l),
  }))

  const anchors = []
  for (let i = 0; i < tagged.length; i++) {
    if (tagged[i].date && tagged[i].amounts.length > 0) anchors.push(i)
  }

  let outOfPeriod = 0
  let undated = 0

  for (let ai = 0; ai < anchors.length; ai++) {
    const idx = anchors[ai]
    const prevIdx = ai > 0 ? anchors[ai - 1] : -1
    const nextIdx = ai < anchors.length - 1 ? anchors[ai + 1] : tagged.length

    const anchor = tagged[idx]
    const isTypeB = !anchor.desc
    const nextIsTypeB = ai < anchors.length - 1 && !tagged[anchors[ai + 1]].desc

    const descParts = []

    if (isTypeB) {
      for (let j = idx - 1; j > prevIdx; j--) {
        if (tagged[j].desc) { descParts.push(tagged[j].desc); break }
      }
    }

    if (anchor.desc) descParts.push(anchor.desc)

    let contEnd = nextIdx
    if (nextIsTypeB) {
      for (let j = nextIdx - 1; j > idx; j--) {
        if (tagged[j].desc) { contEnd = j; break }
      }
    }
    for (let j = idx + 1; j < contEnd; j++) {
      if (tagged[j].desc) descParts.push(tagged[j].desc)
    }

    const amt = anchor.amounts[0]
    if (amt.value === null) continue
    const monto = amt.sign === '+' ? amt.value : -amt.value
    const isoDate = parseScotiaDate(anchor.date, yearResolver)
    if (!isoDate) { undated++; continue }

    if (!isDateInPeriod(isoDate, periodoFrom, periodoTo)) outOfPeriod++

    const desc = normalizeConcepto(descParts.join(' ').replace(/\s{2,}/g, ' ').trim())
    const [yyyy, mm, dd] = isoDate.split('-')

    transactions.push({
      fecha: `${dd}/${mm}/${yyyy}`,
      fecha_us: `${mm}/${dd}/${yyyy}`,
      fecha_iso: isoDate,
      concepto: desc,
      monto,
      moneda,
      tarjeta_cuenta: accountNo,
      destino: '',
      total: null,
      banco: bankId('Scotiabank'),
      tipo: deriveTipo({ monto, concepto: desc }),
      ...(isDateInPeriod(isoDate, periodoFrom, periodoTo) ? {} : { fecha_fuera_de_periodo: true }),
    })
  }

  if (outOfPeriod) {
    warnings.push(warn(
      'DATE_OUT_OF_PERIOD',
      `${outOfPeriod} de ${transactions.length} transacciones quedaron fuera del período ${periodoFrom} .. ${periodoTo}`
    ))
  }
  if (undated) {
    warnings.push(warn(
      'NO_CUTOFF_DATE',
      `${undated} transacciones descartadas: no se pudo determinar su año (fecha DDMMM sin año y período de estado desconocido)`
    ))
  }

  return {
    transactions, fechaCorte,
    bankId: bankId('Scotiabank'), cardType: 'ahorro', cardLast4: accountNo.slice(-8),
    accountNo, periodo: { from: periodoFrom, to: periodoTo },
    warnings,
  }
}

module.exports = { detect, parse }
