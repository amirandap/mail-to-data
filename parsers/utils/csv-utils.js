'use strict'
/**
 * parsers/utils/csv-utils.js
 * CSV reading, encoding detection, sign-detection heuristics,
 * and bank name extraction. No DB interaction.
 */

const fs = require('fs')
const { BANKS, bankId } = require('../../banks')

/** Parse a single CSV line respecting double-quoted fields. */
function parseCsvLine(line) {
  const fields = []
  let cur = '', inQuote = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') { inQuote = !inQuote }
    else if (ch === ',' && !inQuote) { fields.push(cur.trim()); cur = '' }
    else { cur += ch }
  }
  fields.push(cur.trim())
  return fields
}

/**
 * Read a CSV file (path string or raw Buffer), auto-detecting encoding.
 * Handles UTF-16 LE/BE, UTF-8 BOM, and latin-1 fallback.
 */
function readFileContent(input) {
  const raw = Buffer.isBuffer(input) ? input : fs.readFileSync(input)
  if (raw[0] === 0xff && raw[1] === 0xfe) return raw.slice(2).toString('utf16le')
  if (raw[0] === 0xfe && raw[1] === 0xff) {
    const swapped = Buffer.alloc(raw.length - 2)
    for (let i = 2; i + 1 < raw.length; i += 2) { swapped[i - 2] = raw[i + 1]; swapped[i - 1] = raw[i] }
    return swapped.toString('utf16le')
  }
  const stripped = (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) ? raw.slice(3) : raw
  let nullCount = 0
  for (let i = 0; i < Math.min(200, stripped.length); i++) if (stripped[i] === 0) nullCount++
  if (nullCount > 30) return stripped.toString('utf16le')

  // The latin-1 fallback used to sit in a `catch`, which never ran:
  // `Buffer#toString('utf8')` does not throw on invalid bytes — it substitutes
  // U+FFFD (REPLACEMENT CHARACTER) and returns normally. So every latin-1 CSV
  // came through as mojibake ("Descripci�n") and the fallback was dead code.
  // Detect the substitution marker in the RESULT and re-decode.
  const utf8 = stripped.toString('utf8')
  return utf8.includes('\ufffd') ? stripped.toString('latin1') : utf8
}

/**
 * Determine debit/credit sign from a balance-delta comparison.
 * Returns +1 (credit), -1 (debit), or null (inconclusive).
 */
function signFromBalance(montoAbs, prevBalance, newBalance) {
  if (prevBalance === null || newBalance === null || montoAbs === null) return null
  const delta = Math.round((newBalance - prevBalance) * 100)
  const m     = Math.round(montoAbs * 100)
  if (delta === m)  return  1
  if (delta === -m) return -1
  return null
}

/** Debit keywords (transactions that reduce the account balance). */
const DEBIT_RE  = /^(D[eé]b[ií]to|DB\s|Cargo|Retiro(\s|$)|Compra|Pago\s+servici|TRANSFERENCIA\s+A\s|COBRO|RETENCION|Comisi[oó]n)/i
/** Credit keywords (transactions that increase the account balance). */
const CREDIT_RE = /^(Cr[eé]d[ií]to|CR\s|Dep[oó]sito|Reverso\s+D[eé]b|TRANSFERENCIA\s+DE\s|Abono)/i

/** Returns +1, -1, or null based on concepto keywords. */
function signFromKeyword(concepto) {
  if (!concepto) return null
  if (DEBIT_RE.test(concepto))  return -1
  if (CREDIT_RE.test(concepto)) return  1
  return null
}

/**
 * Every name/alias this repo recognizes, DERIVED from banks.js rather than
 * re-listed here. The hand-maintained copy had already drifted: it declared
 * banks with no parser and used display strings that no other layer produced.
 * Longest alias first so "banco bhd leon" wins over "bhd".
 */
const KNOWN_BANKS = Object.freeze(
  BANKS
    .flatMap(b => [b.displayName, ...b.aliases])
    .sort((a, b) => b.length - a.length)
)

/**
 * Extract the bank from the header lines of a CSV (lines before the data row).
 *
 * Returns the CANONICAL BANK ID ('popular'), not a display name. The old
 * version returned 'Banco Popular Dominicano' while every JSON template and
 * every other parser wrote 'popular', so the same bank produced two different
 * values in the `banco` column and any downstream group-by split it in two.
 *
 * @returns {string|null} canonical bank id, or null when unrecognized
 */
function extractBanco(headerLines) {
  const block = headerLines.join(' ')
  for (const name of KNOWN_BANKS) {
    if (block.toLowerCase().includes(String(name).toLowerCase())) return bankId(name)
  }
  // Last resort: a header line that literally starts with "Banco X". Resolve it
  // through the registry too — an unrecognized name yields null rather than a
  // free-text bank that nothing downstream can match.
  const bl = headerLines.find(l => /^Banco\s+\S/i.test(l.trim()))
  if (bl) return bankId(bl.trim())
  return null
}

module.exports = {
  parseCsvLine,
  readFileContent,
  signFromBalance,
  signFromKeyword,
  DEBIT_RE,
  CREDIT_RE,
  KNOWN_BANKS,
  extractBanco,
}
