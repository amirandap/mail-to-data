'use strict'

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const { InMemoryParserRegistry } = require('../../parsing-api/core/registry')
const { ParseRouter } = require('../../parsing-api/core/parse-router')

const file = { originalname: 'estado.csv', buffer: Buffer.from('Fecha,Importe') }

function router(entries) { return new ParseRouter({ registry: new InMemoryParserRegistry(entries) }) }

describe('ParseRouter', () => {
  test('auto-detect picks the highest-confidence parser and normalizes its envelope', async () => {
    const service = router([
      { id: 'bank.low', module: 'bank-statement', template: 'popular.csv-v1', priority: 100, detect: async () => 0.5, execute: async () => ({ rows: [{ amount: 1 }] }) },
      { id: 'bank.high', module: 'bank-statement', template: 'popular.csv-v2', priority: 1, detect: async () => 0.9, execute: async () => ({ confidence: 0.9, needsReview: true, data: { transactions: [] }, warnings: ['missing account'] }) },
    ])
    const result = await service.parse({ file, request: { module: 'bank-statement' } })
    assert.deepEqual(result, { module: 'bank-statement', parser: 'bank.high', template: 'popular.csv-v2', status: 'parsed', confidence: 0.9, needsReview: true, data: { transactions: [] }, warnings: ['missing account'] })
  })

  test('forced parser bypasses auto-detection and rejects incompatible module', async () => {
    const service = router([{ id: 'invoice.ecf', module: 'invoice', template: 'ecf.xml-v1', strategies: ['xml'], detect: () => 0, execute: async () => ({ data: { rnc: '1' } }) }])
    const result = await service.parse({ file, request: { parser: 'invoice.ecf' } })
    assert.equal(result.parser, 'invoice.ecf')
    await assert.rejects(() => service.parse({ file, request: { module: 'bank-statement', parser: 'invoice.ecf' } }), { code: 'PARSER_MODULE_MISMATCH' })
  })

  test('auto mode falls through a failing candidate and reports attempted parsers', async () => {
    const service = router([
      { id: 'broken.one', module: 'receipt', detect: () => 1, execute: async () => { throw Object.assign(new Error('bad'), { code: 'BAD_FORMAT' }) } },
      { id: 'working.two', module: 'receipt', detect: () => 0.5, execute: async () => ({ data: { total: 10 } }) },
    ])
    assert.equal((await service.parse({ file, request: { module: 'receipt' } })).parser, 'working.two')
    const none = router([{ id: 'broken.one', module: 'receipt', detect: () => 1, execute: async () => { throw new Error('bad') } }])
    await assert.rejects(() => none.parse({ file, request: { module: 'receipt' } }), error => error.code === 'NO_PARSER_MATCHED' && error.details.attempted[0].parser === 'broken.one')
  })

  test('rejects invalid strategy before invoking a parser', async () => {
    const service = router([{ id: 'bank.csv', module: 'bank-statement', detect: () => 1, execute: async () => ({}) }])
    await assert.rejects(() => service.parse({ file, request: { strategy: 'magic' } }), { code: 'INVALID_PARSE_OPTION' })
  })
})
