'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const { createAdapter } = require('../parsing-api/modules/receipt')

test('receipt adapter preserves payment fields and removes decrypted temporary files', async () => {
  let source
  const parsed = { fecha: '01/10/2026', monto: 120, moneda: 'DOP', numeroRef: '123' }
  const adapter = createAdapter({ api: {
    decryptPdf(file, password) { source = file; assert.equal(password, 'request-only') },
    pdfToText() { return { layout: '', raw: '' } },
    classifyFile() { return 'pdf-banreservas-recibo' },
    banreservasRecibo: { parseRecibo() { return parsed } },
  } })
  const result = await adapter.parse({ buffer: Buffer.from('pdf'), fileName: 'receipt.pdf', options: { password: 'request-only' } })
  assert.deepEqual(result.data.parsed, parsed)
  assert.equal(result.resolution.module, 'receipt')
  assert.equal(result.data.file_type, 'pdf-banreservas-recibo')
  assert.equal(fs.existsSync(source), false)
})

test('a bank statement is a no-match, not a receipt, and temporary files are removed', async () => {
  let source
  const adapter = createAdapter({ api: {
    decryptPdf(file) { source = file }, pdfToText() { return {} }, classifyFile() { return 'pdf-statement' },
  } })
  await assert.rejects(adapter.parse({ buffer: Buffer.from('pdf'), fileName: 'statement.pdf' }), { code: 'NO_PARSER_MATCHED' })
  assert.equal(fs.existsSync(source), false)
})
