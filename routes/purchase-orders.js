'use strict'
/**
 * routes/purchase-orders.js
 *
 * POST /purchase-orders
 *   Extracts a client purchase order (e.g. a customer/restaurant
 *   PO PDF) into structured JSON via Claude vision + forced tool-use. Client
 *   PO layouts have no fixed template — each client lays theirs out
 *   differently — so unlike /invoices (deterministic per-provider parsing),
 *   this route always calls out to Claude (see ../parsers/purchase-order-ai.js).
 *
 *   Body: multipart/form-data
 *     file          — required — the PO PDF
 *     cliente_email — optional — sender's email, passthrough for the caller's dedup key
 *     email_body    — optional — plain-text email body; some senders (e.g.
 *                      automated distributors) put the full structured
 *                      PO data directly in the email body instead of a nicely laid
 *                      out PDF, so both are considered together when present.
 *     context_extra — optional — opaque extra context text appended to the prompt
 *                      (e.g. a product catalog or known product-name mappings).
 *     model         — optional — override for the built-in Claude model.
 *                      DEBE estar en la allowlist (ver ALLOWED_MODELS).
 *     system_prompt — optional — ADMINISTRATIVO (x-admin-key). Override del
 *                      prompt de extracción.
 *     tool_schema   — optional — ADMINISTRATIVO (x-admin-key). JSON Schema
 *                      completo, máximo 32 KB. JSON inválido → 400.
 *
 * ── Por qué hay una llave administrativa ─────────────────────────────────────
 * `system_prompt`, `model`, `tool_schema` y `context_extra` llegaban del cuerpo
 * SIN NINGUNA validación y aterrizaban tal cual en la petición a Anthropic.
 * Con el despliegue por defecto del repo (sin API_KEY) eso era un proxy abierto
 * a Claude facturado al operador: cualquiera podía mandar su propio prompt, y
 * `model` sin allowlist permitía apuntar al modelo más caro del catálogo.
 * `tool_schema` era además un JSON.parse de tamaño ilimitado.
 *
 * El caso de uso real (una app cliente trae su prompt versionado desde su
 * propia tabla `prompt_versions`) sigue funcionando: esa relación es de
 * servidor a servidor y debe llevar `x-admin-key`. Lo que ya no funciona es que
 * la traiga un anónimo.
 *
 * ⚠️ Requires ANTHROPIC_API_KEY to be configured — see the header comment in
 * ../parsers/purchase-order-ai.js for the current deployment gap.
 */

const { Router } = require('express')
const fs         = require('fs')
const db         = require('../db')
const { extractPurchaseOrder, ALLOWED_MODELS: PARSER_ALLOWED_MODELS } = require('../parsers/purchase-order-ai')

const { UPLOAD_LIMITS, makeUpload, autoCleanup, requireFile } = require('./_upload')
const { httpError, serverError, attachWarnings, optionalString, requireAdmin } = require('./_http')

const router = Router()

// Límites por campo. `tool_schema` se acota además explícitamente a 32 KB más
// abajo para poder devolver 413 (y no el 400 genérico de multer).
const MAX_TOOL_SCHEMA_BYTES = 32 * 1024
const MAX_SYSTEM_PROMPT_BYTES = 64 * 1024
const MAX_CONTEXT_EXTRA_BYTES = 64 * 1024
const MAX_EMAIL_BODY_BYTES    = 128 * 1024

const upload = makeUpload({
  exts: ['pdf'],
  maxBytes: UPLOAD_LIMITS.purchaseOrder,
  maxFields: 8,
  maxFieldBytes: 256 * 1024,   // techo duro; cada campo tiene el suyo, más bajo
})

/**
 * Allowlist explícita de modelos. Sin ella, `model` del cuerpo permitía apuntar
 * al modelo más caro del catálogo con la factura del operador.
 *
 * Configurable por despliegue con PO_ALLOWED_MODELS (lista separada por comas);
 * la lista vive en ../parsers/purchase-order-ai.js.
 */
const ALLOWED_MODELS = new Set(PARSER_ALLOWED_MODELS)

const _insertExtraction = db.prepare(`
  INSERT INTO purchase_orders_extractions
    (source_file, cliente_email, po_number, cliente_nombre, cliente_rnc, direccion_envio,
     direccion_facturacion, fecha_orden, fecha_entrega, monto_estimado, lineas_count, extraction_result)
  VALUES
    (@source_file, @cliente_email, @po_number, @cliente_nombre, @cliente_rnc, @direccion_envio,
     @direccion_facturacion, @fecha_orden, @fecha_entrega, @monto_estimado, @lineas_count, @extraction_result)
`)

// ── POST / ────────────────────────────────────────────────────────────────────

router.post('/', upload.single('file'), autoCleanup, requireFile('file'), async (req, res) => {
  const tmpPath      = req.file.path
  const originalName = req.file.originalname || 'purchase-order.pdf'
  const body         = req.body || {}

  const clienteEmail = optionalString('cliente_email', body.cliente_email, { maxBytes: 320 })
  const emailBody    = optionalString('email_body',    body.email_body,    { maxBytes: MAX_EMAIL_BODY_BYTES })
  const contextExtra = optionalString('context_extra', body.context_extra, { maxBytes: MAX_CONTEXT_EXTRA_BYTES })

  // ── model: allowlist ────────────────────────────────────────────────────────
  const model = optionalString('model', body.model)
  if (model && !ALLOWED_MODELS.has(model)) {
    throw httpError(
      400,
      `Model "${model}" is not allowed on this deployment. Allowed: ${[...ALLOWED_MODELS].join(', ')}`,
      { code: 'MODEL_NOT_ALLOWED' },
    )
  }

  // ── system_prompt / tool_schema: sólo con x-admin-key ───────────────────────
  const rawSystemPrompt = body.system_prompt
  const rawToolSchema   = body.tool_schema
  if ((rawSystemPrompt !== undefined && rawSystemPrompt !== null && rawSystemPrompt !== '') ||
      (rawToolSchema   !== undefined && rawToolSchema   !== null && rawToolSchema   !== '')) {
    requireAdmin(req, 'Overriding system_prompt or tool_schema')
  }

  const systemPrompt = optionalString('system_prompt', rawSystemPrompt, { maxBytes: MAX_SYSTEM_PROMPT_BYTES })

  let toolSchema = null
  if (rawToolSchema !== undefined && rawToolSchema !== null && rawToolSchema !== '') {
    if (typeof rawToolSchema !== 'string') {
      throw httpError(400, 'Field "tool_schema" must be a JSON-encoded string.', { code: 'INVALID_FIELD' })
    }
    if (Buffer.byteLength(rawToolSchema, 'utf8') > MAX_TOOL_SCHEMA_BYTES) {
      throw httpError(413, `Field "tool_schema" exceeds the ${MAX_TOOL_SCHEMA_BYTES}-byte limit.`, { code: 'TOOL_SCHEMA_TOO_LARGE' })
    }
    try {
      toolSchema = JSON.parse(rawToolSchema)
    } catch (e) {
      throw httpError(400, `Invalid JSON in tool_schema: ${e.message}`, { code: 'INVALID_TOOL_SCHEMA' })
    }
    if (!toolSchema || typeof toolSchema !== 'object' || Array.isArray(toolSchema)) {
      throw httpError(400, 'Field "tool_schema" must decode to a JSON Schema object.', { code: 'INVALID_TOOL_SCHEMA' })
    }
  }

  let pdfBuffer
  try {
    pdfBuffer = fs.readFileSync(tmpPath)
  } catch (e) {
    throw serverError(`could not read uploaded file ${tmpPath}: ${e.message}`, e)
  }

  let extracted
  try {
    extracted = await extractPurchaseOrder({
      pdfBuffer,
      emailBody,
      filename: originalName,
      systemPrompt,
      toolSchema,
      model,
      contextExtra,
    })
  } catch (extractErr) {
    console.error('[mail-to-data/purchase-orders] Extraction failed:', extractErr)
    // 502: el proveedor externo falló. El mensaje puede llevar detalles de la
    // petición a Anthropic, así que no se expone.
    throw httpError(502, 'Purchase order extraction failed', {
      expose: true,
      code: 'EXTRACTION_FAILED',
      cause: extractErr,
    })
  }

  const lineas = Array.isArray(extracted.lineas) ? extracted.lineas : []

  const result = {
    po_number:             extracted.po_number,
    cliente_nombre:        extracted.cliente_nombre,
    cliente_rnc:           extracted.cliente_rnc,
    direccion_envio:       extracted.direccion_envio,
    direccion_facturacion: extracted.direccion_facturacion,
    fecha_orden:           extracted.fecha_orden,
    fecha_entrega:         extracted.fecha_entrega,
    monto_estimado:        extracted.monto_estimado,
    lineas,
    meta: {
      source_file:       originalName,
      extraction_source: 'claude-vision',
      model:             model || null,
    },
  }

  try {
    // Audit copy in this service's own SQLite — not the tenant DB.
    _insertExtraction.run({
      source_file:            originalName,
      cliente_email:          clienteEmail,
      po_number:              result.po_number,
      cliente_nombre:         result.cliente_nombre,
      cliente_rnc:            result.cliente_rnc,
      direccion_envio:        result.direccion_envio,
      direccion_facturacion:  result.direccion_facturacion,
      fecha_orden:            result.fecha_orden,
      fecha_entrega:          result.fecha_entrega,
      monto_estimado:         result.monto_estimado,
      lineas_count:           lineas.length,
      extraction_result:      JSON.stringify(result),
    })
  } catch (dbErr) {
    // Audit-write failure shouldn't hide a successful extraction from the caller,
    // pero tampoco puede ser invisible: se marca en la respuesta.
    console.error('[mail-to-data/purchase-orders] Audit insert failed:', dbErr)
    result.meta.persisted = false
  }
  if (result.meta.persisted === undefined) result.meta.persisted = true

  return res.json(attachWarnings(result, extracted))
})

module.exports = router
