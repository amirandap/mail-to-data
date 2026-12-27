'use strict'
/**
 * parsers/purchase-order-ai.js
 *
 * Extracts structured data from a client purchase order (e.g. a customer
 * ordering from a supplier) using Claude vision + forced tool-use.
 *
 * Unlike the deterministic parsers elsewhere in this repo (bill-pdf.js,
 * ecf-xml.js, the bank statement engines), purchase order PDFs have NO fixed
 * template — every client lays theirs out differently — so pattern
 * matching doesn't work here. This module always calls out to the Anthropic
 * Messages API and forces structured output via tool-use, so the
 * capability is reusable and testable.
 *
 * Some senders (e.g. automated senders) put the full
 * structured PO data directly in the email body instead of a nicely laid out
 * PDF — when `emailBody` is provided, it's sent to Claude alongside the PDF
 * so either source (or both) can supply the fields.
 *
 * ── Prompt/schema: DB-driven, not hardcoded ─────────────────────────────────
 * The SYSTEM_PROMPT and EXTRACT_TOOL constants below are only the DEFAULT
 * behavior, used when a caller doesn't override them. The versioned source of
 * truth for a tenant's prompt/schema (e.g. una empresa's `purchase_orders`
 * pipeline) lives in a `prompt_versions` table — but NOT in this service's own
 * storage. The service is a generic executor: the caller owns its prompts and
 * passes `systemPrompt`/`toolSchema` in each request.
 *
 * ── Auth ──────────────────────────────────────────────────────────────────
 * Prefers `process.env.ANTHROPIC_API_KEY` (the standard Anthropic env var,
 * sent as `x-api-key`). Never hardcode a key here.
 *
 * If `ANTHROPIC_API_KEY` is not set, falls back to `ANTHROPIC_OAUTH_TOKEN` sent
 * as `Authorization: Bearer`. Prefer a dedicated API key.
 *
 * extractPurchaseOrder({ pdfBuffer, emailBody, filename, systemPrompt, toolSchema, model, contextExtra })
 *   → Promise<object>
 *   `systemPrompt`, `toolSchema` (a full JSON Schema matching the shape of
 *   EXTRACT_TOOL.input_schema), `model`, and `contextExtra` (opaque extra
 *   context text, e.g. a product catalog or known product-name mappings) are
 *   all OPTIONAL overrides — when omitted, today's built-in defaults are used
 *   unchanged, so existing callers keep working exactly as before. The tool's
 *   `name`/`description` (extract_purchase_order) stay fixed regardless of
 *   `toolSchema` — only the `input_schema` portion is swappable.
 *   Returns only the extraction fields (po_number, cliente_nombre,
 *   fecha_orden, fecha_entrega, monto_estimado, lineas) — the caller
 *   (routes/purchase-orders.js) attaches `meta`.
 */

const fs = require('node:fs')

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'
const MODEL             = 'claude-opus-4-8'

/**
 * A long purchase order (dozens of line items) exhausted the old 4096-token
 * budget partway through the `tool_use` block. The API then returned
 * `stop_reason: 'max_tokens'` with a PARTIAL `input` object that still looked
 * structurally valid, so a truncated `lineas[]` was returned as if complete.
 * The budget is raised and, more importantly, truncation is now detected —
 * see the `max_tokens` check below.
 */
const MAX_TOKENS        = 16000

/** Hard request timeout. Without one, a stalled connection hangs the route forever. */
const REQUEST_TIMEOUT_MS = 120_000

/**
 * Models this module will call.
 *
 * `model` arrives from the caller (routes/purchase-orders.js passes it through
 * from the request body / the tenant's `prompt_versions` row). Forwarding an
 * arbitrary caller-supplied string to the API let a caller pick any model —
 * including a far more expensive one — on this service's credentials. The
 * allowlist keeps that decision here.
 */
const DEFAULT_ALLOWED_MODELS = [
  'claude-opus-4-8',   // el default (MODEL)
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
]

/** Única allowlist, compartida con la ruta. PO_ALLOWED_MODELS la reemplaza. */
const ALLOWED_MODELS = Object.freeze((() => {
  const configured = String(process.env.PO_ALLOWED_MODELS || '').split(',').map(m => m.trim()).filter(Boolean)
  return configured.length ? [...new Set(configured)] : DEFAULT_ALLOWED_MODELS
})())

// La empresa que RECIBE las órdenes: es el vendedor, nunca el cliente.
const COMPANY_NAME = process.env.PO_COMPANY_NAME || 'the company running this service'
const COMPANY_RNC = (process.env.PO_COMPANY_RNC || '').replace(/\D/g, '')
const OWN_RNC_NOTE = COMPANY_RNC ? ` Never return ${COMPANY_RNC} as cliente_rnc.` : ''

const EXTRACT_TOOL = {
  name: 'extract_purchase_order',
  description:
    'Record the structured purchase order data found in the document and/or email text. ' +
    'Use null for any field you cannot find — never guess or fabricate a value.',
  input_schema: {
    type: 'object',
    properties: {
      po_number: {
        type: ['string', 'null'],
        description: 'The purchase order number as printed, e.g. "OC-00001"',
      },
      cliente_nombre: {
        type: ['string', 'null'],
        description: `Client name as it appears on the document, not ${COMPANY_NAME} itself`,
      },
      cliente_rnc: {
        type: ['string', 'null'],
        description:
          'The CLIENT\'s own RNC/tax ID (the buyer issuing this PO), digits only. Documents often print the ' +
          `vendor's RNC too; this field is ONLY for the client's.${OWN_RNC_NOTE}`,
      },
      direccion_envio: {
        type: ['string', 'null'],
        description:
          'The physical delivery/shipping address — where the ordered goods should actually be delivered ' +
          '(e.g. a specific branch, warehouse, or loading dock). This can differ from the billing ' +
          'entity\'s registered address when a central purchasing office orders on behalf of a branch.',
      },
      direccion_facturacion: {
        type: ['string', 'null'],
        description:
          'The billing/invoicing address of the ordering entity, as printed on the document (the address ' +
          'tied to cliente_nombre / cliente_rnc, not the delivery location).',
      },
      fecha_orden: {
        type: ['string', 'null'],
        description: 'Order date, normalized to ISO YYYY-MM-DD',
      },
      fecha_entrega: {
        type: ['string', 'null'],
        description: 'Requested delivery date, normalized to ISO YYYY-MM-DD',
      },
      monto_estimado: {
        type: ['number', 'null'],
        description: 'Estimated total amount of the order',
      },
      lineas: {
        type: 'array',
        description: 'Order line items. Empty array if none can be extracted.',
        items: {
          type: 'object',
          properties: {
            producto:        { type: 'string', description: 'Product description/SKU exactly as printed' },
            cantidad:        { type: ['number', 'null'], description: 'Quantity ordered' },
            precio_unitario: { type: ['number', 'null'], description: 'Unit price' },
            producto_id: {
              type: ['integer', 'null'],
              description: 'The internal Odoo product ID for this line item, ONLY if a product catalog or known-mappings context was provided in this request AND you can confidently match this line to one of those entries. Null if no catalog/mappings context was given, or if you cannot confidently match — never guess an ID.',
            },
          },
          required: ['producto', 'cantidad', 'precio_unitario', 'producto_id'],
          additionalProperties: false,
        },
      },
    },
    required: [
      'po_number', 'cliente_nombre', 'cliente_rnc', 'direccion_envio', 'direccion_facturacion',
      'fecha_orden', 'fecha_entrega', 'monto_estimado', 'lineas',
    ],
    additionalProperties: false,
  },
}

// A deployment can keep its own prompt, with its business context, in a private file.
const PROMPT_FILE = process.env.PO_SYSTEM_PROMPT_FILE

const SYSTEM_PROMPT = PROMPT_FILE ? fs.readFileSync(PROMPT_FILE, 'utf8').trim() : `You extract structured purchase order data for ${COMPANY_NAME}, the vendor being \
ordered from. You will be given a client purchase order PDF (the layout varies by client, there is no \
fixed template) and, optionally, the plain-text body of the email it arrived in. Some senders put the full \
structured PO data in the email body, so consider both sources and use whichever contains the data.

These documents commonly print TWO RNCs and TWO addresses: the client's (the buyer) and the vendor's.${OWN_RNC_NOTE} \
direccion_envio (delivery address) and direccion_facturacion (billing address) both refer to the CLIENT side. \
When the document distinguishes the two, capture them separately.

Extract exactly what is printed. Do not guess, infer, or normalize product names or descriptions. \
Dates must be normalized to ISO YYYY-MM-DD. Any field you cannot find must be null (or an empty array \
for lineas), never fabricated. Call the extract_purchase_order tool exactly once with your findings.`

/**
 * @param {object} params
 * @param {Buffer} params.pdfBuffer        - the PO PDF file contents
 * @param {string} [params.emailBody]      - plain-text email body, if provided
 * @param {string} [params.filename]       - original filename, for error messages only
 * @param {string} [params.systemPrompt]   - override for the built-in SYSTEM_PROMPT
 * @param {object} [params.toolSchema]     - override for EXTRACT_TOOL.input_schema (full JSON Schema)
 * @param {string} [params.model]          - override for the built-in MODEL; must be
 *   one of ALLOWED_MODELS, otherwise the call throws before any request is made
 * @param {string} [params.contextExtra]   - opaque extra context appended to the user message
 *   (e.g. a product catalog or known product-name mappings) — this module doesn't
 *   need to know what's inside it, it's just passed through to Claude
 * @returns {Promise<{po_number:?string, cliente_nombre:?string, cliente_rnc:?string,
 *   direccion_envio:?string, direccion_facturacion:?string, fecha_orden:?string,
 *   fecha_entrega:?string, monto_estimado:?number, lineas:Array}>}
 */
async function extractPurchaseOrder({ pdfBuffer, emailBody, filename, systemPrompt, toolSchema, model, contextExtra }) {
  const apiKey     = process.env.ANTHROPIC_API_KEY
  const oauthToken = process.env.ANTHROPIC_OAUTH_TOKEN
  if (!apiKey && !oauthToken) {
    throw new Error(
      'Neither ANTHROPIC_API_KEY nor ANTHROPIC_OAUTH_TOKEN is set. A dedicated Anthropic ' +
      'API key (preferred, console.anthropic.com) or the OAuth-token stopgap must be ' +
      'configured for this service (.env / Doppler) before purchase order extraction can run.'
    )
  }
  const authHeaders = apiKey
    ? { 'x-api-key': apiKey }
    : { 'Authorization': `Bearer ${oauthToken}` }
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new Error('pdfBuffer is required and must be a non-empty Buffer')
  }

  const content = [
    {
      type: 'document',
      source: {
        type: 'base64',
        media_type: 'application/pdf',
        data: pdfBuffer.toString('base64'),
      },
    },
  ]

  let userText = `Extract the purchase order data from the attached PDF${filename ? ` ("${filename}")` : ''}.`
  if (emailBody && emailBody.trim()) {
    userText += `\n\nThe email body that accompanied this PDF (may itself contain the full PO data):\n\n${emailBody.trim()}`
  }
  if (contextExtra && contextExtra.trim()) {
    userText += `\n\nAdditional context for this extraction:\n\n${contextExtra.trim()}`
  }
  content.push({ type: 'text', text: userText })

  // All four of these fall back to the built-in defaults when the caller doesn't
  // supply them, so a caller that passes none of them gets today's exact behavior.
  const effectiveModel = model || MODEL
  if (!ALLOWED_MODELS.includes(effectiveModel)) {
    throw new Error(
      `Unsupported model "${effectiveModel}". Allowed: ${ALLOWED_MODELS.join(', ')}.`
    )
  }
  const effectiveTool = {
    name:          EXTRACT_TOOL.name,
    description:   EXTRACT_TOOL.description,
    input_schema:  toolSchema || EXTRACT_TOOL.input_schema,
  }

  const res = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type':      'application/json',
    },
    body: JSON.stringify({
      model:      effectiveModel,
      max_tokens: MAX_TOKENS,
      system:     systemPrompt || SYSTEM_PROMPT,
      messages:   [{ role: 'user', content }],
      tools:      [effectiveTool],
      tool_choice: { type: 'tool', name: effectiveTool.name },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })

  if (!res.ok) {
    let message = `Anthropic API HTTP ${res.status}`
    try {
      const errBody = await res.json()
      if (errBody?.error?.message) message = `${message}: ${errBody.error.message}`
    } catch { /* ignore body-parse failure, keep generic message */ }
    throw new Error(message)
  }

  const data = await res.json()

  if (data.stop_reason === 'refusal') {
    throw new Error('Claude declined to process this document (stop_reason: refusal)')
  }

  // A response cut off at the token limit still contains a `tool_use` block with
  // a syntactically fine — but INCOMPLETE — `input`. Returning it would hand the
  // caller a purchase order missing an unknown number of line items, with
  // nothing marking it as partial. Truncation is a failed extraction, not a
  // successful one, so it throws.
  if (data.stop_reason === 'max_tokens') {
    const err = new Error(
      `Extraction truncated: the model hit the ${MAX_TOKENS}-token output limit ` +
      `(stop_reason: max_tokens) before finishing the extract_purchase_order call, so any ` +
      `line items it did return are incomplete.`
    )
    // Tagged the same way pdf-utils tags its user-facing failures, and carrying
    // the shared warnings-contract code so the route can surface it as
    // EXTRACTION_TRUNCATED rather than a generic 500.
    err.code = 'EXTRACTION_TRUNCATED'
    err.status = 422
    err.expose = true
    throw err
  }

  const toolUse = (data.content || []).find(block => block.type === 'tool_use' && block.name === 'extract_purchase_order')
  if (!toolUse || !toolUse.input) {
    throw new Error('Claude did not return the expected extract_purchase_order tool call')
  }

  const out = toolUse.input

  // Si el modelo devuelve el RNC propio como si fuera del cliente, mejor null.
  const rncDigitsOnly = (out.cliente_rnc || '').replace(/\D/g, '')
  const cliente_rnc = rncDigitsOnly && rncDigitsOnly !== COMPANY_RNC ? rncDigitsOnly : null

  return {
    po_number:             out.po_number             ?? null,
    cliente_nombre:        out.cliente_nombre         ?? null,
    cliente_rnc,
    direccion_envio:       out.direccion_envio        ?? null,
    direccion_facturacion: out.direccion_facturacion  ?? null,
    fecha_orden:           out.fecha_orden            ?? null,
    fecha_entrega:         out.fecha_entrega          ?? null,
    monto_estimado:        out.monto_estimado         ?? null,
    lineas:                Array.isArray(out.lineas) ? out.lineas : [],
  }
}

module.exports = { ALLOWED_MODELS, extractPurchaseOrder }
