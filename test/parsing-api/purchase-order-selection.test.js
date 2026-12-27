'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createDefaultParseRouter } = require('../../parsing-api/bootstrap')

const image = { originalname: 'foto.png', buffer: Buffer.from('no es una orden') }

test('module=auto nunca envía un documento al parser de IA', async () => {
  const { parseRouter } = createDefaultParseRouter()
  await assert.rejects(() => parseRouter.parse({ file: image, request: {} }), error =>
    error.code === 'NO_PARSER_MATCHED' && !error.details.attempted.some(a => a.parser.startsWith('purchase-order')))
})

test('module=purchase-order sí lo selecciona', async () => {
  const { parseRouter } = createDefaultParseRouter()
  const candidates = await parseRouter._selectCandidates({ module: 'purchase-order', parser: 'auto', template: 'auto', strategy: 'auto', options: {} }, image)
  assert.deepEqual(candidates.map(c => c.id), ['purchase-order.openai-responses-v1'])
})
