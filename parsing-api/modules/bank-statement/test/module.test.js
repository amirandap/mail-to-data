'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { manifest } = require('../manifest')
const { detectCandidates } = require('../detector')
const { normalize } = require('../normalizer')
const { validate } = require('../validator')
const { createAdapter, resolveTemplateId } = require('../adapter')

describe('bank-statement module', () => {
  test('declares code-owned bank parser inventory', () => {
    assert.equal(manifest.id, 'bank-statement')
    assert.ok(manifest.parsers.some(parser => parser.id === 'bank-statement.popular-csv-v1'))
    assert.deepEqual(manifest.acceptedExtensions, ['csv', 'xls', 'xlsx', 'pdf'])
  })

  test('detects a forced template without reading an actual file', () => {
    const [candidate] = detectCandidates({ fileName: 'estado.csv', templateId: 'popular-ahorro' })
    assert.equal(candidate.module, 'bank-statement')
    assert.equal(candidate.parser.id, 'bank-statement.popular-csv-v1')
    assert.equal(candidate.score, 1)
  })

  test('normalizes legacy rows into the module schema', () => {
    const data = normalize({
      template: { id: 'popular-ahorro', banco: 'popular', moneda: 'DOP' },
      rows: [{ fecha: '02/01/2026', concepto: 'COMPRA', monto: -25, moneda: 'DOP', tarjeta_cuenta: '12345678', banco: 'popular' }],
      meta: {},
    })
    assert.deepEqual(data.issuer, { id: 'popular', name: 'Banco Popular Dominicano' })
    assert.equal(data.account.maskedNumber, '****5678')
    assert.equal(data.transactions.length, 1)
  })

  test('marks ambiguous signs as needing review', () => {
    const rows = [{ fecha: '02/01/2026', concepto: 'MOVIMIENTO', monto: 25, signo_indeterminado: true }]
    const result = validate({ issuer: { id: 'popular' }, transactions: rows }, rows)
    assert.equal(result.needsReview, true)
    assert.ok(result.warnings.some(item => item.code === 'SIGN_UNDETERMINED'))
  })

  test('delegates to the legacy pipeline and emits the common envelope', async () => {
    let received
    const adapter = createAdapter({ pipeline: async input => {
      received = input
      return {
        template: { id: 'popular-ahorro', banco: 'popular', moneda: 'DOP' },
        rows: [{ fecha: '02/01/2026', concepto: 'COMPRA', monto: -25, moneda: 'DOP', banco: 'popular' }],
        meta: { cuenta: '00001234' },
      }
    } })
    const result = await adapter.parse({ buffer: Buffer.from('synthetic'), fileName: 'estado.csv', template: 'popular-ahorro' })
    assert.equal(received.templateId, 'popular-ahorro')
    assert.equal(result.status, 'parsed')
    assert.equal(result.module.id, 'bank-statement')
    assert.equal(result.resolution.template.id, 'popular-ahorro')
    assert.equal(result.data.account.maskedNumber, '****1234')
  })

  test('rejects incompatible forced parser/template pairs', () => {
    assert.throws(
      () => resolveTemplateId({ parser: 'bank-statement.popular-csv-v1', template: 'scotiabank-credit-pdf' }),
      { code: 'INVALID_SELECTION' },
    )
  })
})
