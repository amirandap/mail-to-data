'use strict'

const { manifest } = require('./manifest')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { decryptPdf } = require('../../../parsers/utils/pdf-utils')

const DEFAULT_TEMPLATE = Object.freeze({
  model: 'gpt-5-mini',
  reasoningEffort: 'medium',
  promptCacheKey: 'file-parsing-purchase-order-v1',
  systemPrompt: 'Extract this purchase order. Return null for unknown scalar values and an empty array for unknown line items. Do not invent product identifiers.',
  schema: {
    type: 'object', additionalProperties: false,
    required: ['po_number', 'cliente_nombre', 'cliente_rnc', 'proveedor_nombre', 'proveedor_rnc', 'fecha_orden', 'fecha_entrega', 'moneda', 'subtotal', 'impuesto_monto', 'monto_estimado', 'lineas'],
    properties: {
      po_number: { type: ['string', 'null'] }, cliente_nombre: { type: ['string', 'null'] }, cliente_rnc: { type: ['string', 'null'] },
      proveedor_nombre: { type: ['string', 'null'] }, proveedor_rnc: { type: ['string', 'null'] }, fecha_orden: { type: ['string', 'null'] },
      fecha_entrega: { type: ['string', 'null'] }, moneda: { type: ['string', 'null'] }, subtotal: { type: ['number', 'null'] },
      impuesto_monto: { type: ['number', 'null'] }, monto_estimado: { type: ['number', 'null'] },
      lineas: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['descripcion', 'codigo', 'cantidad', 'precio_unitario', 'importe'], properties: {
        descripcion: { type: ['string', 'null'] }, codigo: { type: ['string', 'null'] }, cantidad: { type: ['number', 'null'] }, precio_unitario: { type: ['number', 'null'] }, importe: { type: ['number', 'null'] },
      } } },
    },
  },
})

function invalidSelection(message) {
  const error = new Error(message)
  error.code = 'INVALID_SELECTION'
  error.status = 400
  return error
}

function createAdapter({ execute, decrypt = decryptPdf } = {}) {
  if (typeof execute !== 'function') throw new TypeError('purchase-order adapter requires an OpenAI executor.')
  return {
    manifest,
    async parse({ buffer, fileName, parser = 'auto', template = 'auto', options = {}, templateConfig } = {}) {
      if (!Buffer.isBuffer(buffer) || !fileName) throw invalidSelection('purchase-order parsing requires a file buffer and filename.')
      if (parser !== 'auto' && parser !== 'purchase-order.openai-responses-v1') throw invalidSelection(`Unknown purchase-order parser: ${parser}`)
      if (template !== 'auto' && !/^[a-z][a-z0-9._-]*$/.test(template)) throw invalidSelection(`Invalid purchase-order template: ${template}`)
      const configured = { ...DEFAULT_TEMPLATE, ...(templateConfig || {}) }
      const decrypted = decryptIfPdf({ buffer, fileName, decrypt })
      const response = await execute({ buffer: decrypted, fileName, context: options.context, template: configured })
      const data = normalize(response.data)
      return {
        status: 'parsed', confidence: 0.9, needsReview: data.lineas.length === 0,
        data, warnings: data.lineas.length === 0 ? ['No line items were extracted; review required.'] : [],
        resolution: { module: manifest.id, parser: { id: 'purchase-order.openai-responses-v1', version: manifest.version }, template: { id: template === 'auto' ? 'purchase-order.generic-v1' : template, version: String(configured.version || 'v1') }, strategy: 'vision', confidence: 0.9 },
      }
    },
  }
}

function decryptIfPdf({ buffer, fileName, decrypt }) {
  if (path.extname(fileName).toLowerCase() !== '.pdf') return buffer
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-parsing-po-'))
  try {
    const source = path.join(tempDir, path.basename(fileName))
    fs.writeFileSync(source, buffer)
    decrypt(source)
    return fs.readFileSync(source)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

function normalize(raw = {}) {
  const text = value => typeof value === 'string' && value.trim() ? value.trim() : null
  const number = value => Number.isFinite(value) ? value : null
  return {
    poNumber: text(raw.po_number), customer: { name: text(raw.cliente_nombre), taxId: text(raw.cliente_rnc) },
    supplier: { name: text(raw.proveedor_nombre), taxId: text(raw.proveedor_rnc) }, orderDate: text(raw.fecha_orden), deliveryDate: text(raw.fecha_entrega),
    currency: text(raw.moneda), totals: { subtotal: number(raw.subtotal), tax: number(raw.impuesto_monto), total: number(raw.monto_estimado) },
    lineas: Array.isArray(raw.lineas) ? raw.lineas.map(line => ({ description: text(line.descripcion), code: text(line.codigo), quantity: number(line.cantidad), unitPrice: number(line.precio_unitario), total: number(line.importe) })) : [],
  }
}

module.exports = { createAdapter, DEFAULT_TEMPLATE, decryptIfPdf }
