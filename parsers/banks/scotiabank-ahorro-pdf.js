'use strict'
/**
 * parsers/banks/scotiabank-ahorro-pdf.js
 * Parser for Scotiabank savings account (CUENTA DE AHORRO SCOTIAMAX) PDF statements.
 *
 * Transaction amounts are tagged "RD$ X,XXX.XX +" (credit) or "RD$ X,XXX.XX -" (debit).
 * Dates are DDMMM format (e.g. "02JUN") — the YEAR IS NOT PRINTED, so it must be
 * inferred from the statement period (see `yearInPeriod` in utils/common.js).
 *
 * The PDF has a vertical watermark "CUENTA DE AHORRO SCOTIAMAX" + account digits
 * appearing as fragments (CU, ENT, AH, OR, RO, SC, OTI, AM, AX) at line edges.
 */

const config = require('../../config')
const { bankId } = require('../../banks')
const {
  parseMonto, MONTHS_ES_ABBR, yearInPeriod, isDateInPeriod,
  deriveTipo, normalizeConcepto, warn,
} = require('../utils/common')

function detect(layoutText) {
  return /CUENTA DE AHORRO SCOTIAMAX/i.test(layoutText) &&
    /Transacciones\(retiros y dep[oó]sitos\)/i.test(layoutText)
}

/**
 * "28DIC" / "28DIC25" → ISO date.
 *
 * When the string carries no year (the normal case on these statements), the
 * year is taken from `yearResolver(mm)` — a function that knows the statement
 * period — rather than from a single "statement year". Applying one year to
 * every date put 28DIC of a "26DIC25 a 25ENE26" statement in December 2026.
 *
 * @param {string} dateStr
 * @param {(mm:string)=>number|null} yearResolver
 */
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

// ── Watermark cleanup ─────────────────────────────────────────────────────────
// "A", "DE" and bare digits are NOT watermark fragments in any useful sense:
// they are ordinary Spanish words and legitimate data. Stripping a trailing "A"
// truncated real descriptions — "PAGO PROVEEDOR ACME S A" came out as
// "PAGO PROVEEDOR ACME S" — and stripping a trailing digit ate account
// fragments. Only the fragments that are unambiguous noise are removed.
const WMARK_FRAGMENTS = ['CU', 'ENT', 'AH', 'OR', 'RO', 'SC', 'OTI', 'AM', 'AX']
const WMARK_ALT       = WMARK_FRAGMENTS.join('|')

// A whole line that is nothing but "A", "DE" or a digit still IS watermark
// noise, and a left-edge fragment is only ever dropped from the indentation —
// neither can truncate a description. It is the RIGHT edge, where real words
// end, that must stay conservative.
const WMARK_ONLY  = new RegExp(`^\\s*(?:${WMARK_ALT}|A|DE|\\d)\\s*$`)
const WMARK_LEFT  = new RegExp(`^(?:${WMARK_ALT}|A|DE)\\s{2,}`)
const WMARK_RIGHT = new RegExp(`\\s+(?:${WMARK_ALT})\\s*$`)

/**
 * Build the skip patterns for one parse call.
 *
 * This used to be a module-level array mutated with `.push()` at require() time
 * based on `process.env` — mutable global state whose contents depended on when
 * the module was first imported, and which could not be changed afterwards
 * (tests, a rotated config). It is rebuilt per call now.
 */
function buildSkipPatterns() {
  const patterns = [
    /Fecha de la\b/i, /\btransacci[oó]n\b/i, /Descripci[oó]n/i, /\bCantidad\b/i,
    /CR[ÉE]DITO/i, /D[ÉE]BITO/i, /Page \d+ of \d+/i, /Su CUENTA DE AHORRO/i,
    /Telescotia/i, /scotiabank\.com/i, /®Marca registrada/i,
    /^\s*\d{9,}\s*$/,
  ]
  // PDF headers/footers repeat the account holder's name as watermark noise.
  // There's no generic way to detect "a person's name" in free text, so this is
  // opt-in per deployment: set PDF_STATEMENT_HOLDER_NAME to the name as it
  // appears on your statements (e.g. "JOHN DOE") to filter it out too.
  const holder = (config.PDF_STATEMENT_HOLDER_NAME || '').trim()
  if (holder) patterns.push(new RegExp(holder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
  return patterns
}

function extractTxLines(layoutText, skipPatterns) {
  const lines = layoutText.split('\n')
  const out = []
  let inTx = false

  for (const raw of lines) {
    if (/Transacciones\(retiros y dep[oó]sitos\)/i.test(raw)) { inTx = true; continue }
    if (inTx && /Balance Final/i.test(raw)) break
    if (inTx && /DETALLES DEL CARGO/i.test(raw)) break
    if (!inTx) continue

    if (WMARK_ONLY.test(raw)) continue
    if (skipPatterns.some(re => re.test(raw))) continue
    if (/Balance Inicial/i.test(raw) && !/\d{2}[A-Z]{3}\s/.test(raw.slice(0, 20))) continue

    let l = raw.replace(WMARK_RIGHT, '').trimEnd()
    const lm = l.match(WMARK_LEFT)
    if (lm) l = '      ' + l.slice(lm[0].length)

    // After cleanup, re-check for leftover watermark fragments
    if (WMARK_ONLY.test(l)) continue

    if (l.trim()) out.push(l)
  }
  return out
}

// ── Amount regex ──────────────────────────────────────────────────────────────
// Built fresh per use. A module-level /g regex carries `lastIndex` between
// calls, which is why the old code needed a defensive `RE_AMT.lastIndex = 0`
// — one forgotten reset and amounts start being skipped mid-statement.
const RE_AMT_SRC = String.raw`RD\$\s*(-?[\d,]+\.\d{2})\s*([+-])`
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
    .replace(/RD\$\s*-?[\d,]+\.\d{2}/g, '')  // unsigned balance amounts
    .replace(/^\s*\d{2}[A-Z]{3}\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * Parse the statement.
 *
 * Each transaction in the PDF follows one of two patterns:
 *   Type A: date + description + amount on same line (e.g. "01SEP  CR TRANSF. DE  RD$ 103,000.00 +")
 *   Type B: date + amount only, description on a PRECEDING line (e.g. "01SEP  RD$ 15,000.00 -")
 *
 * Between consecutive anchors (date+amount lines), non-anchor lines are either:
 *   - Continuation of the previous transaction (e.g. "TRF A: 1111", sender details)
 *   - Preamble description for the next transaction (only when next anchor is Type B)
 *
 * Rule: if next anchor is Type B (no desc), the LAST between-line is its preamble;
 *       remaining between-lines are continuation of the current anchor.
 *
 * @returns {{transactions, fechaCorte, bankId, cardType, cardLast4, accountNo,
 *            periodo, warnings}}
 */
function parse(layoutText, fileName) {
  const warnings = []

  // ── Period ──────────────────────────────────────────────────────────────────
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

  /**
   * Year for a bare DDMMM date. Derived ONLY from the statement's own period.
   *
   * There is deliberately no `new Date().getFullYear()` fallback: it made the
   * output depend on the container's clock, so the same historical PDF parsed
   * in January and in December produced different dates, and reprocessing an
   * archive silently rewrote every year to "now".
   */
  const yearResolver = mm => yearInPeriod(mm, periodoFrom, periodoTo)

  if (!periodoFrom || !periodoTo) {
    warnings.push(warn(
      'NO_CUTOFF_DATE',
      'No se pudo leer "Periodo de Estado" del PDF; sin el período no se puede inferir el año ' +
      'de las fechas DDMMM y no se emiten transacciones'
    ))
  }

  const fnm = String(fileName || '').match(/(\d{4})(\d{2})(\d{2})[-.]/)
  const fechaCorte = periodoTo || (fnm ? `${fnm[1]}-${fnm[2]}-${fnm[3]}` : null)

  // ── Account ─────────────────────────────────────────────────────────────────
  const am = layoutText.match(/N[úu]mero de cuenta:\s*(\d{9,})/)
  const accountNo = am ? am[1] : ''
  const last8 = accountNo.slice(-8) || ''

  // ── Transactions ────────────────────────────────────────────────────────────
  const txLines = extractTxLines(layoutText, buildSkipPatterns())
  const transactions = []

  // Tag each line with parsed components
  const tagged = txLines.map(l => ({
    date: (l.match(RE_DATE) || [])[1] || null,
    amounts: extractAmounts(l),
    desc: stripAmountsAndDate(l),
  }))

  // Find anchors (lines with date + at least one signed amount)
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
    const isTypeB = !anchor.desc  // no description text on the date+amount line
    const nextIsTypeB = ai < anchors.length - 1 && !tagged[anchors[ai + 1]].desc

    const descParts = []

    // ── Preamble (Type B only): last desc line before this anchor ──
    if (isTypeB) {
      for (let j = idx - 1; j > prevIdx; j--) {
        if (tagged[j].desc) {
          descParts.push(tagged[j].desc)
          break
        }
      }
    }

    // ── Anchor's own description (Type A) ──
    if (anchor.desc) descParts.push(anchor.desc)

    // ── Continuation lines after this anchor ──
    // If next anchor is Type B, exclude the last desc line (it's next's preamble)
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

    // ── Assert the date really belongs to this statement's period ────────────
    // The year is INFERRED, so it must be checked against the period it was
    // inferred from. A date outside the period means the inference (or the
    // extracted period itself) is wrong, and every amount on that row is
    // landing in the wrong month.
    if (!isDateInPeriod(isoDate, periodoFrom, periodoTo)) outOfPeriod++

    const desc = normalizeConcepto(
      descParts.join(' ').replace(/\s{2,}/g, ' ').trim()
    )

    const [yyyy, mm, dd] = isoDate.split('-')

    transactions.push({
      fecha: `${dd}/${mm}/${yyyy}`,
      fecha_us: `${mm}/${dd}/${yyyy}`,
      fecha_iso: isoDate,
      concepto: desc,
      monto,
      moneda: 'DOP',
      tarjeta_cuenta: accountNo,
      destino: '',
      total: null,
      // bank name, not the account label (that's `tarjeta_cuenta`/cardType)
      banco: bankId('Scotiabank'),
      tipo: deriveTipo({ monto, concepto: desc }),
      ...(isDateInPeriod(isoDate, periodoFrom, periodoTo) ? {} : { fecha_fuera_de_periodo: true }),
    })
  }

  if (outOfPeriod) {
    warnings.push(warn(
      'DATE_OUT_OF_PERIOD',
      `${outOfPeriod} de ${transactions.length} transacciones quedaron fuera del período ` +
      `${periodoFrom} .. ${periodoTo}; el año de las fechas DDMMM se infiere del período, ` +
      `así que una fecha fuera de rango indica que el período o la fecha se leyeron mal`
    ))
  }
  if (undated) {
    warnings.push(warn(
      'NO_CUTOFF_DATE',
      `${undated} transacciones descartadas: no se pudo determinar su año ` +
      `(fecha DDMMM sin año y período de estado desconocido)`
    ))
  }

  return {
    transactions, fechaCorte,
    bankId: bankId('Scotiabank'), cardType: 'ahorro', cardLast4: last8,
    accountNo, periodo: { from: periodoFrom, to: periodoTo },
    warnings,
  }
}

module.exports = { detect, parse }
