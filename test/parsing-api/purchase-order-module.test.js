'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createAdapter } = require('../../parsing-api/modules/purchase-order/adapter')

test('purchase-order module uses the registry-owned template and normalizes OpenAI output', async () => {
  let seen
  const adapter = createAdapter({
    decrypt: () => {},
    execute: async request => { seen = request; return { data: { po_number: 'PO-42', cliente_nombre: 'Cliente', cliente_rnc: null, proveedor_nombre: 'Proveedor', proveedor_rnc: null, fecha_orden: null, fecha_entrega: null, moneda: 'DOP', subtotal: 100, impuesto_monto: 18, monto_estimado: 118, lineas: [{ descripcion: 'Vino', codigo: 'V-1', cantidad: 2, precio_unitario: 50, importe: 100 }] } } },
  })
  const result = await adapter.parse({ buffer: Buffer.from('%PDF'), fileName: 'orden.pdf', options: { context: 'Cliente email: a@b.com' }, templateConfig: { model: 'gpt-test', systemPrompt: 'Prompt versionado' } })
  assert.equal(seen.template.model, 'gpt-test')
  assert.equal(seen.context, 'Cliente email: a@b.com')
  assert.equal(result.data.poNumber, 'PO-42')
  assert.equal(result.data.lineas[0].description, 'Vino')
})
