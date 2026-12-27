'use strict'
/**
 * parsers/bills/utils.js
 * Shared helpers for bill provider parsers — parseDate, parseMonto.
 * Extracted to avoid circular dependency with bill-pdf.js.
 */

const { parseMonto, monthNumber, ALL_MONTHS } = require('../utils/common')

// The three month tables that used to live here (MESES, MONTHS_EN, ALL_MONTHS)
// were 0-BASED while the other five copies in this repo were 1-based, so every
// use had to remember to add 1. They now come from utils/common.js, where the
// single table is 1-based and its values are already zero-padded '01'..'12'
// strings — `monthNumber()` returns exactly what a date string needs.

/**
 * Parse a date string in various formats → DD/MM/YYYY
 */
function parseDate(str) {
  if (!str) return null
  str = str.trim()

  let m = str.match(/(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})/)
  if (m) {
    const [, a, b, y] = m
    const day = Number(a), month = Number(b), year = Number(y)
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`
    }
  }

  m = str.match(/(\d{4})-(\d{2})-(\d{2})/)
  if (m) {
    const [, y, mo, d] = m
    return `${d}/${mo}/${y}`
  }

  m = str.match(/(\d{1,2})\s+(?:de\s+)?(\w+)\s+(?:de(?:l)?\s+)?(\d{4})/i)
  if (m) {
    const [, d, mesStr, y] = m
    const mm = monthNumber(mesStr)
    if (mm) return `${String(Number(d)).padStart(2, '0')}/${mm}/${y}`
  }

  m = str.match(/(\w+)\s+(\d{1,2}),?\s+(\d{4})/i)
  if (m) {
    const [, mesStr, d, y] = m
    const mm = monthNumber(mesStr)
    if (mm) return `${String(Number(d)).padStart(2, '0')}/${mm}/${y}`
  }

  return null
}

// `parseMonto` is NOT defined here any more — it is re-exported from
// utils/common.js, which re-exports money.js. The local copy tested for the
// European pattern with `/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/` and otherwise
// stripped commas, so "45,250" (a payroll-sized amount) became 45.250.

module.exports = { parseDate, parseMonto, ALL_MONTHS, monthNumber }
