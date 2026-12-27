'use strict'
/**
 * parsing-api/routes/receipts.js
 *
 * POST /receipts
 *   Accepts a PDF file, classifies it, and parses it if it is a receipt type
 *   (Apple receipt, Banreservas transfer receipt, Scotiabank Pago al Instante).
 *
 *   Returns:
 *     { file_type: 'pdf-receipt' | 'pdf-banreservas-recibo' | 'pdf-scotiabank-pago', parsed: {...} }
 *     { file_type: 'pdf-statement', parsed: null, layout_text, raw_text }  ← caller should use /bank-statements
 *     HTTP 422 { error, file_type: 'unknown' }                             ← unrecognised PDF
 *
 *   `file_type` / `canonical_name` son los nombres canónicos; `fileType` /
 *   `canonicalName` se mantienen como alias para no romper clientes vivos.
 *
 *   The layout_text / raw_text fields allow the caller to pass pre-extracted text
 *   to /bank-statements (avoiding a second pdftotext run).
 *
 * This endpoint owns all parsing logic for receipt-type PDFs so that the main
 * application (routes/upload.js) remains free of file-parsing code.
 *
 * ── Limpieza de temporales ───────────────────────────────────────────────────
 * NO hay llamadas manuales a cleanup() en este archivo. El middleware
 * `autoCleanup` registra el borrado en `res.on('finish'|'close')`, así que el
 * temporal desaparece por CUALQUIER salida: respuesta normal, excepción, o
 * cliente que corta la conexión.
 *
 * Eso arregla un agujero real: la rama `pdf-receipt` era la única sin try/catch
 * (sus hermanas sí lo tenían), así que una excepción de `appleReceipts.parseOne`
 * salía antes del `cleanup(tmpPath)` — el cliente recibía 500 donde las otras
 * daban 422 y el PDF de hasta 25 MB quedaba huérfano en el directorio temporal
 * para siempre. `classifyFile()` tampoco estaba protegido.
 */

const { Router } = require('express')

const { pdfToText, classifyFile } = require('../parsers')
const appleReceipts               = require('../parsers/apple-receipts')
const banreservasRecibo           = require('../parsers/banreservas-recibo')
const scotiabankPago              = require('../parsers/scotiabank-pago-instante')

const { UPLOAD_LIMITS, makeUpload, autoCleanup, requireFile } = require('./_upload')
const { httpError, serverError, attachWarnings } = require('./_http')

const router = Router()

const upload = makeUpload({ exts: ['pdf'], maxBytes: UPLOAD_LIMITS.receipt })

/**
 * Ejecuta un parser de recibo. Toda excepción se convierte en 422 con el
 * `file_type` que se había clasificado — nunca escapa como 500, y nunca deja
 * el temporal atrás (de eso se encarga autoCleanup).
 */
function runParser(label, fileType, fn) {
  try {
    return fn()
  } catch (e) {
    // Mensaje ESTABLE: `e.message` de un parser puede llevar la ruta del
    // temporal o un fragmento del PDF. El detalle va al log del servidor.
    throw parseFailure(label, fileType, e)
  }
}

/**
 * 422 "reconocido pero roto" con el `file_type` clasificado.
 *
 * Se responde aquí, y no lanzando al manejador central, porque el cuerpo lleva
 * un campo estructurado (`file_type`) que el manejador central no transporta —
 * y el contrato publicado de esta ruta es `422 { error, file_type }`. Los
 * mensajes son textos curados de esta ruta, nunca `e.message` de un 5xx: la
 * excepción original viaja como `cause` para que quede en el log del servidor.
 */
function parseFailure(message, fileType, cause) {
  const err = httpError(422, message, { code: 'RECEIPT_PARSE_FAILED', cause })
  err.body = { error: message, code: 'RECEIPT_PARSE_FAILED', file_type: fileType, fileType }
  return err
}

/** Envía el 4xx curado, con su cuerpo estructurado. */
function fail(res, err) {
  if (err.cause) console.warn('[parsing-api/receipts]', err.message, '—', err.cause.message)
  return res.status(err.status).json(err.body)
}

/** Respuesta de éxito con `file_type`/`canonical_name` + alias camelCase. */
function ok(res, { fileType, canonicalName, parsed, extra = {}, source }) {
  const payload = {
    file_type: fileType,
    fileType,                          // alias camelCase — no romper clientes vivos
    parsed,
    ...extra,
  }
  if (canonicalName !== undefined) {
    payload.canonical_name = canonicalName
    payload.canonicalName  = canonicalName   // alias camelCase
  }
  return res.json(attachWarnings(payload, source))
}

// ── POST / ────────────────────────────────────────────────────────────────────

router.post('/', upload.single('file'), autoCleanup, requireFile('file'), (req, res) => {
  const tmpPath      = req.file.path
  const originalName = req.file.originalname || 'upload.pdf'

  let layout, raw
  try {
    ;({ layout, raw } = pdfToText(tmpPath))
  } catch (e) {
    const err = httpError(422, 'PDF text extraction failed', { code: 'PDF_TEXT_EXTRACTION_FAILED', cause: e })
    err.body = { error: err.message, code: 'PDF_TEXT_EXTRACTION_FAILED', file_type: 'pdf', fileType: 'pdf' }
    return fail(res, err)
  }

  // classifyFile() tampoco estaba protegido: un regex que revienta con un texto
  // raro daba 500 y filtraba la traza interna.
  let kind
  try {
    kind = classifyFile(originalName, { layout, raw })
  } catch (e) {
    throw serverError(`classifyFile failed for ${originalName}: ${e.message}`, e)
  }

  // For bank statements — return text so caller can relay it to /bank-statements
  if (kind === 'pdf-statement') {
    return ok(res, {
      fileType: 'pdf-statement',
      parsed: null,
      extra: { layout_text: layout, raw_text: raw },
    })
  }

  if (kind === 'pdf-receipt') {
    const { parsed, error } = runParser('Apple receipt parse error', kind, () => appleReceipts.parseOne(tmpPath))
    if (error || !parsed) {
      return fail(res, parseFailure(error || 'Could not parse Apple receipt', kind))
    }
    return ok(res, {
      fileType: 'pdf-receipt',
      canonicalName: appleReceipts.canonicalReceiptName(parsed),
      source: parsed,
      parsed: {
        type:     parsed.type,
        dateIso:  parsed.dateIso,
        totalUsd: parsed.totalUsd,
        items:    parsed.items,
        orderId:  parsed.orderId,
      },
    })
  }

  if (kind === 'pdf-banreservas-recibo') {
    const parsed = runParser('Banreservas receipt parse error', kind, () => banreservasRecibo.parseRecibo(tmpPath))
    if (!parsed) {
      return fail(res, parseFailure('No date/amount found in Banreservas receipt', kind))
    }
    return ok(res, {
      fileType: 'pdf-banreservas-recibo',
      canonicalName: (() => {
        const slug = (parsed.destinatario || 'transferencia').toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]+/g, '_').replace(/(^_|_$)/g, '').slice(0, 50)
        const fechaSlug = String(parsed.fecha || '').split('/').reverse().join('_')
        return `banreservas_recibo_${fechaSlug}_${slug}_${parsed.numeroRef || 'sin_ref'}.pdf`
      })(),
      source: parsed,
      parsed: {
        fecha:        parsed.fecha,
        monto:        parsed.monto,
        moneda:       parsed.moneda,
        tipo:         parsed.tipo,
        destinatario: parsed.destinatario,
        cuenta4:      parsed.cuenta4,
        numeroRef:    parsed.numeroRef,
      },
    })
  }

  if (kind === 'pdf-scotiabank-pago') {
    const parsed = runParser('Scotiabank Pago al Instante parse error', kind, () => scotiabankPago.parseOne(tmpPath))
    if (!parsed) {
      return fail(res, parseFailure('Could not parse Scotiabank payment confirmation', kind))
    }
    return ok(res, {
      fileType: 'pdf-scotiabank-pago',
      canonicalName: scotiabankPago.canonicalName(parsed),
      source: parsed,
      parsed: {
        subtipo:            parsed.subtipo,
        fecha:              parsed.fecha,
        fechaIso:           parsed.fechaIso,
        monto:              parsed.monto,
        moneda:             parsed.moneda,
        referencia:         parsed.referencia,
        bancoOrigen:        parsed.bancoOrigen,
        bancoDestino:       parsed.bancoDestino,
        cuentaOrigen:       parsed.cuentaOrigen,
        cuentaDestino:      parsed.cuentaDestino,
        nombreBeneficiario: parsed.nombreBeneficiario,
        cuenta4:            parsed.cuenta4,
      },
    })
  }

  // Unknown PDF type — "no reconocido" aquí SÍ es 422 y no 200 porque /receipts
  // no ofrece una alternativa: el archivo ya se subió y no hay más que probar.
  // (En /invoice-xml y /invoice-qr, que son rutas alternativas del MISMO flujo,
  // "no reconocido" es 200 con matched:false para que el cliente encadene el
  // fallback sin dos ramas distintas.)
  const unknown = httpError(
    422,
    'PDF not recognised — not a bank statement, Apple receipt, Banreservas receipt, or Scotiabank payment confirmation',
    { code: 'PDF_NOT_RECOGNISED' },
  )
  unknown.body = { error: unknown.message, code: 'PDF_NOT_RECOGNISED', file_type: 'unknown', fileType: 'unknown' }
  return fail(res, unknown)
})

// El único punto donde se renderizan los 4xx curados lanzados desde dentro del
// handler (runParser). Los errores sin `body` (5xx, o los del middleware de
// subida) siguen hacia el manejador central de server.js sin tocarse.
router.use((err, _req, res, next) => {
  if (err && err.body && err.status >= 400 && err.status < 500) return fail(res, err)
  return next(err)
})

module.exports = router
