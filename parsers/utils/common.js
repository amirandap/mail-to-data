'use strict'
/**
 * parsers/utils/common.js
 * Shared pure helpers used by both CSV and PDF parsers.
 * No I/O — safe to require anywhere, including API routes.
 *
 * This module is deliberately thin: money parsing lives in `money.js` and bank
 * identity lives in `banks.js`. Everything here either re-exports those or adds
 * parser-specific date/label helpers. Do NOT reintroduce local copies of
 * `parseMonto` or a bank-name→slug table.
 */

const path = require('path')
const { parseMonto } = require('../../money')
const { bankId }     = require('../../banks')

// ─── Warning codes (contract shared with routes/) ────────────────────────────
/**
 * The only codes a parser may put in its `warnings[]`. Routes propagate these
 * verbatim into the response JSON, so the set must stay closed.
 */
const WARNING_CODES = Object.freeze({
  VERIFICATION_MISMATCH:  'VERIFICATION_MISMATCH',
  DATE_OUT_OF_PERIOD:     'DATE_OUT_OF_PERIOD',
  SIGN_UNDETERMINED:      'SIGN_UNDETERMINED',
  NO_CUTOFF_DATE:         'NO_CUTOFF_DATE',
  CURRENCY_ASSUMED:       'CURRENCY_ASSUMED',
  DEDUP_DROPPED:          'DEDUP_DROPPED',
  EXTRACTION_TRUNCATED:   'EXTRACTION_TRUNCATED',
})

/** Build one `warnings[]` entry, validating the code against WARNING_CODES. */
function warn(code, detail) {
  if (!WARNING_CODES[code]) throw new Error(`Unknown warning code: ${code}`)
  return { code, detail: String(detail) }
}

// ─── Month name tables ───────────────────────────────────────────────────────
// One table, 1-based, values are ZERO-PADDED STRINGS ('01'..'12'). Six divergent
// copies used to live in bills/utils.js, banreservas-recibo.js,
// scotiabank-pago-instante.js, apple-receipts.js (twice) and
// banks/scotiabank-ahorro-pdf.js — one of them 0-based, which is exactly the
// kind of off-by-one that silently shifts a whole statement by a month.

/** Spanish 3-letter uppercase abbreviations, as printed on Scotiabank PDFs. */
const MONTHS_ES_ABBR = Object.freeze({
  ENE: '01', FEB: '02', MAR: '03', ABR: '04', MAY: '05', JUN: '06',
  JUL: '07', AGO: '08', SEP: '09', OCT: '10', NOV: '11', DIC: '12',
})

/** Every month spelling this repo has ever seen, lowercase key → '01'..'12'. */
const ALL_MONTHS = Object.freeze({
  // Spanish, full
  enero: '01', febrero: '02', marzo: '03', abril: '04', mayo: '05', junio: '06',
  julio: '07', agosto: '08', septiembre: '09', setiembre: '09', octubre: '10',
  noviembre: '11', diciembre: '12',
  // Spanish, abbreviated
  ene: '01', feb: '02', mar: '03', abr: '04', may: '05', jun: '06',
  jul: '07', ago: '08', sept: '09', oct: '10', nov: '11', dic: '12',
  // English, full
  january: '01', february: '02', march: '03', april: '04', june: '06',
  july: '07', august: '08', september: '09', october: '10', november: '11',
  december: '12',
  // English, abbreviated
  jan: '01', apr: '04', aug: '08', sep: '09', dec: '12',
})

/**
 * Month name (any language/abbreviation above) → '01'..'12', or null.
 * Accents are stripped so "Diciembre" and "diciembre" both resolve.
 */
function monthNumber(name) {
  if (!name) return null
  const key = String(name)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/\.$/, '')
  return ALL_MONTHS[key] || null
}

// ─── Money ───────────────────────────────────────────────────────────────────
// Re-exported from money.js so every parser resolves to the SAME implementation.
// See money.js for why: the local copy that used to live here did
// `parseFloat(str.replace(/,/g, ''))`, which turned "1.234,56" into 1.234.

// ─── Dates ───────────────────────────────────────────────────────────────────

/**
 * DD/MM/YYYY → MM/DD/YYYY (US format used by the `fecha_us` column).
 * Returns null when the input is not a parseable DD/MM/YYYY date.
 *
 * Returning null is load-bearing: the old version returned the input untouched
 * on failure, so a value that was NOT reordered still landed in `fecha_us` and
 * was read downstream as month-first. A silently mislabeled date is worse than
 * a missing one.
 */
function toUsDate(d) {
  const m = d && String(d).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (!m) return null
  const dd = m[1].padStart(2, '0')
  const mm = m[2].padStart(2, '0')
  if (!isRealDate(m[3], mm, dd)) return null
  return `${mm}/${dd}/${m[3]}`
}

/**
 * DD/MM/YYYY → YYYY-MM-DD ISO date, or null.
 * Pads single-digit components: without padding this produced "2026-3-5",
 * which sorts lexicographically AFTER "2026-12-01" and broke every
 * min/max-by-string date range in the repo.
 */
function dmyToIso(dmy) {
  if (!dmy) return null
  const m = String(dmy).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (!m) return null
  const dd = m[1].padStart(2, '0')
  const mm = m[2].padStart(2, '0')
  if (!isRealDate(m[3], mm, dd)) return null
  return `${m[3]}-${mm}-${dd}`
}

/** True when yyyy-mm-dd is a real calendar date (rejects 31/02, month 13, ...). */
function isRealDate(yyyy, mm, dd) {
  const y = Number(yyyy), mo = Number(mm), d = Number(dd)
  if (!(mo >= 1 && mo <= 12) || !(d >= 1 && d <= 31)) return false
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

/**
 * Infer the year of a day/month that was printed WITHOUT one, given the
 * statement period it belongs to.
 *
 * A statement period routinely straddles a year boundary ("26DIC25 a 25ENE26").
 * Stamping every date with the period's END year puts December of the previous
 * year one year into the future; stamping `new Date().getFullYear()` makes the
 * result depend on the container clock and corrupts any reprocessing of
 * historical files.
 *
 * Rule: month >= the period's START month → the start year, otherwise the end
 * year. This is the same rollover `pdf-utils.expandDate()` applies to Banco
 * Popular's DD/MM dates, expressed for a period with two known endpoints.
 *
 * @param {string} mm            '01'..'12'
 * @param {string} periodoFrom   ISO 'YYYY-MM-DD' — period start
 * @param {string} periodoTo     ISO 'YYYY-MM-DD' — period end
 * @returns {number|null} the four-digit year, or null when the period is unknown
 */
function yearInPeriod(mm, periodoFrom, periodoTo) {
  if (!mm || !periodoFrom || !periodoTo) return null
  const from = String(periodoFrom).match(/^(\d{4})-(\d{2})-\d{2}$/)
  const to   = String(periodoTo).match(/^(\d{4})-(\d{2})-\d{2}$/)
  if (!from || !to) return null
  const yFrom = Number(from[1]), mFrom = Number(from[2])
  const yTo   = Number(to[1])
  if (yFrom === yTo) return yFrom
  return Number(mm) >= mFrom ? yFrom : yTo
}

/** True when ISO date `iso` falls inside [from, to] (inclusive). ISO sorts. */
function isDateInPeriod(iso, from, to) {
  if (!iso || !from || !to) return true   // unknown period → nothing to assert
  return iso >= from && iso <= to
}

// ─── Transaction type ────────────────────────────────────────────────────────

/**
 * Words that mean "money moved between accounts" rather than income/expense.
 * Anchored on word boundaries so "TRANSFERENCIA" matches but "TRF" inside a
 * merchant name does not accidentally win over a real purchase description.
 */
const TRANSFER_RE = /(transferenc|transfer\b|\btransf\b|\btrf\b|pago al instante|\bcr a cta\b|\bach\b)/i

/**
 * THE rule for deriving `tipo`. Five incompatible versions used to exist, so
 * the same deposit came out 'ingreso' from a CSV and 'transferencia' from the
 * PDF of the same account.
 *
 * `monto` must be the FINAL SIGNED amount as it will be stored
 * (negative = money leaving the account / a card charge). The credit-card
 * parsers used to evaluate this against the pre-negation value, which is why
 * their polarity read backwards.
 *
 * @param {{monto:number|null, concepto?:string, esTarjetaCredito?:boolean}} row
 * @returns {'ingreso'|'gasto'|'transferencia'|null}
 */
function deriveTipo({ monto, concepto = '', esTarjetaCredito = false }) {
  if (monto === null || monto === undefined || !Number.isFinite(monto)) return null
  if (TRANSFER_RE.test(String(concepto || ''))) return 'transferencia'
  // On a credit card a positive amount is a payment TO the card, not income.
  if (esTarjetaCredito) return monto < 0 ? 'gasto' : 'transferencia'
  return monto > 0 ? 'ingreso' : 'gasto'
}

// ─── Canonical file names ────────────────────────────────────────────────────

/**
 * Canonical PDF path inside dataDir.
 * Format: dataDir/YYYY/MM/bankid_cardtype_last4_YYYY_MM.pdf
 * Statement month = fechaCorte month (YYYY-MM-DD).
 */
function canonicalPdf(bank, cardType, cardLast4, fechaCorte, dataDir) {
  if (!fechaCorte) return null
  const [y, m] = fechaCorte.split('-').map(Number)
  const yStr   = String(y)
  const mStr   = String(m).padStart(2, '0')
  const parts  = [bank]
  if (cardType)  parts.push(cardType.toLowerCase())
  if (cardLast4) parts.push(cardLast4)
  parts.push(yStr, mStr)
  const name     = parts.join('_') + '.pdf'
  const dir      = path.join(dataDir, yStr, mStr)
  return { dir, name, fullPath: path.join(dir, name) }
}

/**
 * Canonical CSV filename (flat inside dataDir, no subdirectory).
 * Format: bankid_ACCOUNT_YYYY_MM_DD-YYYY_MM_DD.csv
 * rows must have a .fecha field in DD/MM/YYYY format.
 */
function canonicalCsvName(banco, account, rows) {
  const slug      = bankId(banco) || 'banco'
  const acct      = (account || '').replace(/\D/g, '').slice(-8) || 'x'
  const isoDates  = rows.map(r => dmyToIso(r.fecha)).filter(Boolean).sort()
  if (!isoDates.length) return `${slug}_${acct}_unknown.csv`
  const d1 = isoDates[0].replace(/-/g, '_')
  const d2 = isoDates[isoDates.length - 1].replace(/-/g, '_')
  return `${slug}_${acct}_${d1}-${d2}.csv`
}

// ─── Merchant name normalization ─────────────────────────────────────────────

/**
 * Canonical merchant names — applied by every row-producing bank parser via
 * `normalizeConcepto()`. Order matters: more specific patterns must precede
 * generic ones.
 */
const NORMALIZE_RULES = [
  // Uber Eats (check before generic Uber)
  [/\buber\b[^a-z]*eats\b/i,  'Uber Eats'],
  // Uber One membership (check before generic Uber)
  [/\buber\b[^a-z]*one\b/i, 'Uber One'],
  // Uber rides / trips — any remaining Uber variant
  [/\buber\b/i,             'Uber'],
]

/**
 * Normalize well-known merchant names that appear under many variants.
 * Returns the canonical name if a rule matches, otherwise the original concepto.
 */
function normalizeConcepto(concepto) {
  if (!concepto) return concepto
  for (const [re, canonical] of NORMALIZE_RULES) {
    if (re.test(concepto)) return canonical
  }
  return concepto
}

module.exports = {
  parseMonto,          // re-export of money.js — do not shadow
  WARNING_CODES,
  warn,
  MONTHS_ES_ABBR,
  ALL_MONTHS,
  monthNumber,
  toUsDate,
  dmyToIso,
  isRealDate,
  yearInPeriod,
  isDateInPeriod,
  deriveTipo,
  TRANSFER_RE,
  canonicalPdf,
  canonicalCsvName,
  normalizeConcepto,
}
