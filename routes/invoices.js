'use strict'
/**
 * parsing-api/routes/invoices.js
 *
 * POST /invoices
 *   Accepts a bill/invoice PDF, auto-detects the provider (Altice, Claro, …),
 *   extracts due date and amounts, persists to the parsing-api's own database,
 *   and returns the structured result.
 *
 * Response schema: InvoiceResponseSchema (see parsing-api/schemas.js)
 */

const { Router } = require('express')
const db         = require('../db')

// Import bill PDF parser from the parent parsers/ directory
const { parseBillPdf } = require('../parsers/bill-pdf')

const { UPLOAD_LIMITS, makeUpload, autoCleanup, requireFile } = require('./_upload')
const { httpError, serverError, attachWarnings } = require('./_http')

const router = Router()

const upload = makeUpload({ exts: ['pdf'], maxBytes: UPLOAD_LIMITS.invoice })

const _insertInvoice = db.prepare(`
  INSERT INTO invoices (source_file, provider, template, fecha_vencimiento, monto_factura, balance)
  VALUES (@source_file, @provider, @template, @fecha_vencimiento, @monto_factura, @balance)
`)

// ── POST / ────────────────────────────────────────────────────────────────────

router.post('/', upload.single('file'), autoCleanup, requireFile('file'), (req, res) => {
  const tmpPath      = req.file.path
  const originalName = req.file.originalname || 'invoice.pdf'

  // Un PDF que el parser no entiende es un resultado de CLASIFICACIÓN fallida,
  // no una factura vacía.
  //
  // Antes este catch comentaba "Not a hard error — return nulls so caller can
  // handle manually" y a continuación INSERTABA una fila con todos los campos a
  // null antes de responder 200 OK con un `invoice_id` válido: el cliente no
  // tenía ninguna señal de fallo y la tabla de auditoría quedaba con registros
  // indistinguibles de una factura legítimamente vacía. Además era incoherente
  // con el resto del repo, donde el mismo caso da 422 (bank-statements.js,
  // receipts.js). Ahora: 422 con el detalle y sin insertar nada.
  let parsed
  try {
    parsed = parseBillPdf(tmpPath)
  } catch (parseErr) {
    console.warn('[parsing-api/invoices] Could not parse invoice PDF:', parseErr.message)
    // Mensaje estable: `parseErr.message` puede llevar la ruta del temporal.
    throw httpError(
      422,
      'PDF is not a recognized invoice/bill',
      { code: 'INVOICE_NOT_RECOGNIZED', cause: parseErr },
    )
  }

  const providerSlug      = parsed.provider          || null
  const fecha_vencimiento = parsed.fecha_vencimiento || null
  const monto_factura     = parsed.monto_factura     ?? null
  const balance           = parsed.balance           ?? null

  // Persist to parsing-api's own DB
  // template = provider slug for now; will diverge when provider-specific templates are added
  let info
  try {
    info = _insertInvoice.run({
      source_file:       originalName,
      provider:          providerSlug,
      template:          providerSlug,    // template = provider slug for now
      fecha_vencimiento,
      monto_factura,
      balance,
    })
  } catch (dbErr) {
    // 5xx: el mensaje de better-sqlite3 (ruta del fichero, nombre de columna)
    // se registra en el servidor y NUNCA se serializa al cliente.
    throw serverError(`invoices audit insert failed: ${dbErr.message}`, dbErr)
  }

  return res.json(attachWarnings({
    provider:          providerSlug,
    template:          providerSlug,
    fecha_vencimiento,
    monto_factura,
    balance,
    meta: {
      invoice_id:  info.lastInsertRowid,
      source_file: originalName,
    },
  }, parsed))
})

module.exports = router
