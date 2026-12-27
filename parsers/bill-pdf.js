'use strict'
/**
 * parsers/bill-pdf.js
 * Central bill PDF parser — detects provider and delegates to provider-specific modules.
 * Re-exports shared helpers (parseDate, parseMonto) from bills/utils.js.
 */

const { pdfToText } = require('./utils/pdf-utils')
const { parseDate, parseMonto } = require('./bills/utils')

// ── Provider modules (each exports { SLUG, detect, parse }) ────────────────
const providers = [
  require('./bills/altice'),
  require('./bills/claro'),
]

// ── Central parser ─────────────────────────────────────────────────────────

/**
 * Parse a bill PDF — auto-detects provider, delegates to provider module.
 * @param {string} filePath — path to PDF file
 * @returns {{ provider: string|null, fecha_vencimiento: string|null, monto_factura: number|null, balance: number|null }}
 */
function parseBillPdf(filePath) {
  const { layout, raw } = pdfToText(filePath)

  // Detect provider
  for (const mod of providers) {
    if (mod.detect(raw)) {
      const result = mod.parse(layout, raw)
      return { provider: mod.SLUG, ...result }
    }
  }

  // Unknown provider — return nulls
  return { provider: null, fecha_vencimiento: null, monto_factura: null, balance: null }
}

/**
 * Build canonical filename for a bill PDF.
 * Pattern: provider_YYYY_MM.pdf  (periodo month from parsed fecha_vencimiento or manual)
 * @param {string} providerSlug — e.g. 'altice', 'claro'
 * @param {string} periodo — e.g. '2026-03' (YYYY-MM)
 * @returns {string} e.g. 'altice_2026_03.pdf'
 */
function canonicalBillName(providerSlug, periodo) {
  const slug = (providerSlug || 'bill').replace(/[^a-z0-9_-]/gi, '_').toLowerCase()
  if (periodo && /^\d{4}-\d{2}$/.test(periodo)) {
    return `${slug}_${periodo.replace('-', '_')}.pdf`
  }
  // Fallback: provider_timestamp
  return `${slug}_${Date.now()}.pdf`
}

/**
 * Derive periodo (YYYY-MM) from a fecha_vencimiento (DD/MM/YYYY).
 * The billing period is the month before the due date.
 */
function periodoFromVencimiento(fechaVenc) {
  if (!fechaVenc) return null
  const m = fechaVenc.match(/(\d{2})\/(\d{2})\/(\d{4})/)
  if (!m) return null
  let month = Number(m[2])
  let year = Number(m[3])
  // Billing period = month before due date
  month -= 1
  if (month < 1) { month = 12; year -= 1 }
  return `${year}-${String(month).padStart(2, '0')}`
}

module.exports = { parseBillPdf, parseDate, parseMonto, canonicalBillName, periodoFromVencimiento }
