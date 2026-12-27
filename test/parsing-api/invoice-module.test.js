'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createAdapter } = require('../../parsing-api/modules/invoice/adapter')

test('invoice module calls OCR only for an unrecognized invoice when enabled', async () => {
  let ocrCalls = 0
  const adapter = createAdapter({
    parsePdf: () => ({ provider: null, fecha_vencimiento: null, monto_factura: null, balance: null }),
    ocrFallback: async () => { ocrCalls += 1; return { pages: [{ page: 1 }] } },
  })
  const parsed = await adapter.parse({ buffer: Buffer.from('%PDF'), fileName: 'unknown.pdf', options: { allowOcrFallback: true } })
  assert.equal(ocrCalls, 1)
  assert.equal(parsed.resolution.strategy, 'ocr')
  assert.equal(parsed.needsReview, true)
})
