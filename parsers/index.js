'use strict'
/**
 * parsers/index.js
 * Convenience barrel — re-exports the pure parsing/detection API for use in
 * Express upload routes or any other consumer.
 *
 * This service is intentionally stateless: it has no DB-insert helpers here.
 * Persistence (its own audit SQLite) lives in db.js/routes/*, and any
 * downstream system (Odoo, a tenant's own DB) is the caller's responsibility.
 *
 * Usage:
 *   const {
 *     detectAndParsePdf, detectAndParseCsv,
 *     readFileContent,
 *     pdfToText, decryptPdf,
 *     canonicalPdf, canonicalCsvName,
 *   } = require('./parsers')
 */

const { detectAndParsePdf, detectAndParseCsv, detectAndParseXls, detectReceipt, detectBanreservasRecibo, detectScotiabankPago, classifyFile } = require('./detect')
const { readFileContent }                               = require('./utils/csv-utils')
const { pdfToText, pdfToTextLayout, pdfToTextRaw, decryptPdf } = require('./utils/pdf-utils')
const { canonicalPdf, canonicalCsvName }                = require('./utils/common')
const { bankId }                                        = require('../banks')
const appleReceipts                                     = require('./apple-receipts')
const banreservasRecibo                                 = require('./banreservas-recibo')
const scotiabankPago                                    = require('./scotiabank-pago-instante')
const scotiabankAhorro                                  = require('./banks/scotiabank-ahorro-pdf')

module.exports = {
  // detect + parse
  detectAndParsePdf,
  detectAndParseCsv,
  detectAndParseXls,
  detectReceipt,
  detectBanreservasRecibo,
  detectScotiabankPago,
  classifyFile,
  // file reading
  readFileContent,
  pdfToText,
  pdfToTextLayout,
  pdfToTextRaw,
  decryptPdf,
  // canonical naming
  canonicalPdf,
  canonicalCsvName,
  // `bankSlug` from utils/common.js is gone: it declared five banks with no
  // parser and invented a slug for anything it didn't recognize. `bankId`
  // (banks.js) is the single registry and returns null for unknown banks.
  bankId,
  // receipt parsing
  appleReceipts,
  banreservasRecibo,
  scotiabankPago,
  // bank parsers
  scotiabankAhorro,
}
