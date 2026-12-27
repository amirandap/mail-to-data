const test = require('node:test')
const assert = require('node:assert')
const { detectReceipt } = require('../../parsers/apple-receipts')

const RAW = 'Receipt from Acme\nPaid March 3, 2025\nAmount paid $10.00'

test('a configured merchant is recognized, and only when configured', (t) => {
  t.after(() => { delete process.env.RECEIPT_MERCHANTS })
  delete process.env.RECEIPT_MERCHANTS
  assert.strictEqual(detectReceipt(RAW), null)
  process.env.RECEIPT_MERCHANTS = 'Other, Acme'
  assert.strictEqual(detectReceipt(RAW), 'acme')
})
