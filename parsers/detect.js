'use strict'
/**
 * parsers/detect.js
 * Central dispatch layer: given a file (PDF, CSV, XLS), detects format
 * and routes to the correct parser.
 *
 * Bank statements:  detectAndParsePdf, detectAndParseCsv, detectAndParseXls
 * Receipts:         detectReceipt, detectBanreservasRecibo
 * Unified:          classifyFile — determines file kind from extension + content
 */

const scotiabank          = require('./banks/scotiabank-pdf')
const scotiabankAhorro    = require('./banks/scotiabank-ahorro-pdf')
const popularPdf          = require('./banks/popular-pdf')
const popularCsv          = require('./banks/popular-csv')
const banreservasXls      = require('./banks/banreservas-xls')
const appleReceipts       = require('./apple-receipts')
const banreservasRecibo   = require('./banreservas-recibo')
const scotiabankPago      = require('./scotiabank-pago-instante')

/**
 * Try each PDF bank parser in order.
 * @param {string} layoutText  Output of `pdftotext -layout`
 * @param {string} rawText     Output of `pdftotext` (no layout flag)
 * @param {string} fileName    Original filename (for logging only)
 * @returns {{ transactions, fechaCorte, bankId, cardType, cardLast4, billing }}
 */
function detectAndParsePdf(layoutText, rawText, fileName) {
  if (scotiabankAhorro.detect(layoutText)) return scotiabankAhorro.parse(layoutText, fileName)
  if (scotiabank.detect(layoutText)) return scotiabank.parse(layoutText, fileName)
  if (popularPdf.detect(layoutText)) return popularPdf.parse(layoutText, rawText, fileName)
  return { transactions: [], fechaCorte: null, bankId: null, cardType: null, cardLast4: null, billing: null, warnings: [] }
}

/**
 * Auto-detect the CSV format and parse.
 * @param {string} content  File content (string, already decoded)
 * @param {string} fileName Original filename (for logging only)
 * @returns {Array} Parsed transaction rows
 */
function detectAndParseCsv(content, fileName) {
  const parserFn = popularCsv.detect(content)
  // detect() returns null when the content matches neither supported header
  // shape. Calling it unconditionally used to throw a TypeError deep inside the
  // dispatcher for any unrelated CSV; returning null lets the route answer 422.
  if (!parserFn) return null
  return parserFn(content, fileName)
}

/**
 * Parse an XLS/XLSX file, but only after confirming BY CONTENT which bank it
 * comes from.
 *
 * This used to call `banreservasXls.parse()` with no detection at all, and that
 * parser hardcoded `banco: 'Banreservas'` — so any spreadsheet whose columns
 * happened to line up was imported in full under the wrong bank's name. There
 * is exactly one supported XLS format today; when it doesn't match, return null
 * so the caller can answer 422 instead of producing mislabeled rows.
 *
 * @param {string} filePath  Absolute path to file
 * @param {string} fileName  Original filename
 * @returns {{ rows: Array, banco: string, cuenta: string, warnings: Array }|null}
 */
function detectAndParseXls(filePath, fileName) {
  let sheetRows
  try {
    sheetRows = banreservasXls.readSheetRows(filePath)
  } catch {
    return null   // not a readable workbook at all
  }
  if (!banreservasXls.detect(filePath, sheetRows)) return null
  return banreservasXls.parse(filePath, fileName)
}

/**
 * Detect if a PDF is a receipt (Apple, Anthropic).
 * @param {string} rawText  Output of `pdftotext` (no layout flag)
 * @returns {string|null} 'apple'|'anthropic'|null
 */
function detectReceipt(rawText) {
  return appleReceipts.detectReceipt(rawText)
}

/**
 * Detect if a PDF is a Banreservas transfer receipt.
 * Checks both layout and raw text since some are Format 1 (inline) vs Format 2 (label+value).
 * @param {string} layoutText  Layout text from pdfToText
 * @param {string} rawText     Raw text from pdfToText
 * @returns {boolean}
 */
function detectBanreservasRecibo(layoutText, rawText) {
  const text = layoutText + '\n' + rawText
  // Must mention banreservas and have a monto field
  if (!/banreservas/i.test(text)) return false
  if (!/monto/i.test(text)) return false
  // Should have transaction-like indicators
  return /transferencia|pago|transacci/i.test(text)
}

/**
 * Classify a file and determine what pipeline to use.
 * @param {string} fileName  Original filename
 * @param {object} [pdfTexts]  { layout, raw } if already extracted
 * @returns {'csv-statement'|'pdf-statement'|'pdf-receipt'|'pdf-banreservas-recibo'|'xls-statement'|'unknown'}
 */
/**
 * Detect if a PDF is a Scotiabank "Pago al Instante" transfer confirmation.
 * @param {string} layoutText  Layout text from pdfToText
 * @returns {boolean}
 */
function detectScotiabankPago(layoutText) {
  return scotiabankPago.detect(layoutText.replace(/\s+/g, ' '))
}

function classifyFile(fileName, pdfTexts) {
  const ext = (fileName.match(/\.([^.]+)$/)?.[1] || '').toLowerCase()

  if (ext === 'csv') return 'csv-statement'
  // Extension-only: an XLSX still has to pass banreservasXls.detect() by content
  // in detectAndParseXls() before any row is produced.
  if (ext === 'xls' || ext === 'xlsx') return 'xls-statement'

  if (ext === 'pdf' && pdfTexts) {
    const { layout, raw } = pdfTexts
    // Bank statements first (most structured)
    if (scotiabankAhorro.detect(layout) || scotiabank.detect(layout) || popularPdf.detect(layout)) return 'pdf-statement'
    // Scotiabank Pago al Instante transfer confirmations
    if (detectScotiabankPago(layout)) return 'pdf-scotiabank-pago'
    // Receipts
    if (detectReceipt(raw)) return 'pdf-receipt'
    if (detectBanreservasRecibo(layout, raw)) return 'pdf-banreservas-recibo'
  }

  return 'unknown'
}

module.exports = {
  detectAndParsePdf,
  detectAndParseCsv,
  detectAndParseXls,
  detectReceipt,
  detectBanreservasRecibo,
  detectScotiabankPago,
  classifyFile,
}
