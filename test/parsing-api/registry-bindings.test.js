'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { MariaDbRouterRegistry } = require('../../registry/router-adapter')
const { InMemoryParserRegistry } = require('../../parsing-api/core/registry')
const { ParseRouter } = require('../../parsing-api/core/parse-router')

const entry = {
  id: 'bank-statement.popular-csv-v1', module: 'bank-statement', active: true,
  template: null, templateIds: ['popular-ahorro', 'popular-movimientos'],
  strategies: ['native-text'], execute: async () => ({ data: {} }),
}
function mariaRegistry(templates) {
  return new MariaDbRouterRegistry({ entries: [entry], registry: {
    async findCandidates() { return templates.map(template => ({ module_key: 'bank-statement', parser_key: entry.id, template_key: template, parser_version: 'v1' })) },
  } })
}

test('forced multi-template parser only exposes currently published bindings', async () => {
  const registry = mariaRegistry(['popular-ahorro'])
  const parser = await registry.getParser(entry.id, { template: 'auto' })
  assert.equal(parser.template, 'popular-ahorro')
  assert.deepEqual(parser.templateIds, ['popular-ahorro'])
  const multi = await mariaRegistry(['popular-ahorro', 'popular-movimientos']).getParser(entry.id)
  assert.equal(multi.template, null)
  assert.deepEqual(multi.templateIds, ['popular-ahorro', 'popular-movimientos'])
})

test('database adapter filters unsupported strategy before execution', async () => {
  assert.deepEqual(await mariaRegistry(['popular-ahorro']).listActiveParsers({ strategy: 'vision' }), [])
})

test('forced parser accepts its second template in the test registry', async () => {
  let called = false
  const registry = new InMemoryParserRegistry([{ ...entry, execute: async ({ request }) => { called = true; assert.equal(request.template, 'popular-movimientos'); return { data: {} } } }])
  const router = new ParseRouter({ registry })
  await router.parse({ file: { originalname: 'test.csv', buffer: Buffer.from('test') }, request: { module: 'bank-statement', parser: entry.id, template: 'popular-movimientos' } })
  assert.equal(called, true)
})
