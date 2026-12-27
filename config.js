'use strict'
/**
 * config.js — single source of truth for environment configuration.
 *
 * This is the ONLY module that calls `require('dotenv').config()`. Every other
 * module must read its configuration from here instead of touching
 * `process.env` directly or re-loading dotenv (loading it from a library module
 * is a side effect at import time, which makes `parsers/` un-importable in
 * isolation and makes test setup order-dependent).
 *
 * Values that a long-lived process may legitimately want to re-read at call
 * time (secrets rotated in-process, values injected by tests) are exposed as
 * getters, so they are never frozen at require() time. Destructuring them
 * (`const { PDF_PWD } = require('./config')`) snapshots the value — read them
 * as `config.PDF_PWD` inside the function if you need the live value.
 */

const path = require('path')

require('dotenv').config()

/** @returns {string} trimmed env value, or '' when unset. */
const str = (name, fallback = '') => {
  const v = process.env[name]
  return v === undefined || v === null || v === '' ? fallback : String(v).trim()
}

/** @returns {number} parsed int env value, or `fallback` when unset/invalid. */
const int = (name, fallback) => {
  const n = parseInt(process.env[name], 10)
  return Number.isFinite(n) ? n : fallback
}

/** Parse a comma-separated env list into a deduped array of trimmed entries. */
const list = (name) =>
  [...new Set(str(name).split(',').map(s => s.trim()).filter(Boolean))]

/** Express reads a numeric string as an IP list, so hop counts become numbers. */
function trustProxy(value) {
  if (!value || value === 'false') return false
  return /^\d+$/.test(value) ? Number(value) : value
}

const MB = 1024 * 1024

/**
 * Upload / body size limits, shared by every route so they stay consistent.
 * Byte counts are for multer `limits.fileSize`; the `*Body` values are strings
 * for `express.json({ limit })`.
 */
const UPLOAD_LIMITS = Object.freeze({
  statement:     25 * MB, // /bank-statements, /pipeline
  receipt:       25 * MB, // /receipts
  invoice:       15 * MB, // /invoices
  purchaseOrder: 15 * MB, // /purchase-orders
  invoiceQr:     25 * MB, // /invoice-qr
  invoiceXml:     2 * MB, // /invoice-xml
  pdfDecrypt:    40 * MB, // /pdf-decrypt — facturas de hasta 35 MB en producción
  jsonBody:    '10kb',    // global JSON body default
  emailBody:   '1mb',     // /email-transaction — HTML email bodies are large
})

const config = {
  PORT:      int('PORT', 3002),
  BIND_ADDR: str('BIND_ADDR', '127.0.0.1'),

  /** Extra browser origins allowed by CORS, already split/trimmed/deduped. */
  CORS_ALLOWED_ORIGINS: list('CORS_ALLOWED_ORIGIN'),

  /** Express `trust proxy`: hop count (e.g. 1) or subnet list. Off when unset. */
  TRUST_PROXY: trustProxy(str('TRUST_PROXY')),

  /**
   * Where the service's own SQLite audit DB lives. Overridable so the DB can be
   * put on a mounted volume (the Docker image sets PARSING_DATA_DIR=/data).
   */
  DATA_DIR: process.env.PARSING_DATA_DIR
    ? path.resolve(process.env.PARSING_DATA_DIR)
    : path.join(__dirname, 'data'),

  UPLOAD_LIMITS,
}

// Secrets: exposed as getters so they reflect the current process.env value
// rather than whatever was set at the moment this module was first required.
for (const name of ['API_KEY', 'ADMIN_API_KEY', 'PDF_PWD', 'PDF_PASSWORDS', 'PDF_STATEMENT_HOLDER_NAME', 'ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN']) {
  Object.defineProperty(config, name, {
    enumerable: true,
    get: () => str(name),
  })
}

module.exports = config
