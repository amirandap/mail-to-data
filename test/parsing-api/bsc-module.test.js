'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDefaultParseRouter } = require('../../parsing-api/bootstrap')

// Synthetic, non-personal statement with deliberately separate PDF text
// objects for every column. Both currencies have one debit and one credit.
function samplePdf() {
  const rows = [
    [760, [[404, 'FECHA DE CORTE:'], [530, '23/07/2026']]],
    [740, [[404, 'PAGAR ANTES DE:'], [530, '18/08/2026']]],
    [720, [[330, 'NUMERO TARJETA:'], [460, '400000XXXXXX1234']]],
    [680, [[33, 'FECHA'], [85, 'FECHA DE'], [220, 'DESCRIPCION'], [470, 'DEBITO'], [546, 'CREDITO']]],
    [660, [[33, '02/07'], [85, '03/07'], [130, 'SHOP DOP'], [489, '111.11']]],
    [640, [[33, '15/07'], [85, '16/07'], [130, 'PAGO DOP'], [560, '700.00']]],
    [620, [[170, 'TOTAL TRANSACCIONES EN RD$ PESOS'], [489, '111.11'], [560, '700.00']]],
    [600, [[33, '02/07'], [85, '03/07'], [130, 'SHOP USD'], [489, '10.00']]],
    [580, [[33, '15/07'], [85, '16/07'], [130, 'PAGO USD'], [560, '20.00']]],
    [560, [[170, 'TOTAL TRANSACCIONES EN US$ DOLAR'], [489, '10.00'], [560, '20.00']]],
  ]
  const stream = rows.flatMap(([y, cells]) => cells.map(([x, text]) => `BT /F1 9 Tf 1 0 0 1 ${x} ${y} Tm (${text}) Tj ET`)).join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ]
  let pdf = '%PDF-1.4\n', offsets = [0]
  for (let i = 0; i < objects.length; i++) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n` }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf)
}

for (const forced of [false, true]) {
  test(`BSC PDF keeps signed DOP/USD rows and printed totals (${forced ? 'forced' : 'auto'})`, async () => {
    const { parseRouter } = createDefaultParseRouter()
    const result = await parseRouter.parse({ file: { originalname: 'statement.pdf', buffer: samplePdf() }, request: { module: 'bank-statement', ...(forced ? { parser: 'bank-statement.bsc-credit-pdf-v1', template: 'bsc-credit-pdf' } : {}) } })
    assert.equal(result.needsReview, false)
    assert.equal(result.data.closingDate, '2026-07-23')
    assert.equal(result.data.dueDate, '2026-08-18')
    assert.equal(result.data.transactions[0].date, '2026-07-02')
    assert.equal(result.data.transactions[0].fecha, '02/07/2026')
    assert.equal(result.data.transactions[0].fecha_us, '07/02/2026')
    assert.deepEqual(result.data.transactions.map(t => [t.amount, t.currency]), [[-111.11, 'DOP'], [700, 'DOP'], [-10, 'USD'], [20, 'USD']])
    assert.deepEqual(result.data.totals, [{ currency: 'DOP', debit: 111.11, credit: 700 }, { currency: 'USD', debit: 10, credit: 20 }])
  })
}

test('per-request PDF password works without mutating process environment', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsc-password-test-'))
  try {
    const source = path.join(dir, 'source.pdf'), encrypted = path.join(dir, 'encrypted.pdf')
    fs.writeFileSync(source, samplePdf())
    execFileSync('qpdf', ['--encrypt', 'test-password', 'test-owner', '256', '--', source, encrypted])
    const file = { originalname: 'encrypted.pdf', buffer: fs.readFileSync(encrypted) }
    const { parseRouter } = createDefaultParseRouter()
    await assert.rejects(parseRouter.parse({ file, request: { module: 'bank-statement' } }), { code: 'PDF_PASSWORD' })
    const result = await parseRouter.parse({ file, request: { module: 'bank-statement', options: { password: 'test-password' } } })
    assert.equal(result.data.transactions.length, 4)
    // Detection caches are scoped to a request, never to a reusable upload.
    await assert.rejects(parseRouter.parse({ file, request: { module: 'bank-statement', options: { password: 'wrong' } } }), { code: 'PDF_PASSWORD' })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('canonical date aliases normalize existing bank formats without changing legacy rows', () => {
  const { normalize } = require('../../parsing-api/modules/bank-statement/normalizer')
  const data = normalize({ template: { banco: 'popular' }, rows: [{ fecha: '02/07/2026', concepto: 'SHOP', monto: -1, moneda: 'DOP' }], meta: { fechaCorte: '23/07/2026' } })
  assert.equal(data.statementDate, '2026-07-23')
  assert.equal(data.transactions[0].date, '2026-07-02')
  assert.equal(data.transactions[0].postedDate, '2026-07-02')
  assert.equal(data.transactions[0].fecha, '02/07/2026')
})
