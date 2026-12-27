'use strict'
// Run against an isolated MariaDB database after registry:migrate. No customer
// files, credentials, accounting databases or paid extraction APIs are used.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { once } = require('node:events')

function syntheticPdf() {
  const cells = [
    [33, 760, 'BANCO SANTA CRUZ'], [404, 730, 'FECHA DE CORTE:'], [556, 715, '23/07/2026'],
    [404, 695, 'PAGAR ANTES DE:'], [556, 680, '18/08/2026'],
    [404, 660, 'NUMERO TARJETA:'], [512, 645, '400000XXXXXX1234'],
    [33, 620, 'FECHA'], [79, 620, 'FECHA DE'], [258, 620, 'DESCRIPCION'], [470, 620, 'DEBITO'], [546, 620, 'CREDITO'],
    [33, 600, '02/07'], [85, 600, '03/07'], [126, 600, 'COMPRA LOCAL'], [489, 600, '111.11'],
    [33, 580, '15/07'], [85, 580, '16/07'], [126, 580, 'PAGO'], [566, 580, '500.00'],
    [171, 560, '** TOTAL TRANSACCIONES EN RD$ PESOS **'], [489, 560, '111.11'], [560, 560, '500.00'],
    [33, 530, '17/07'], [85, 530, '18/07'], [126, 530, 'COMPRA USD'], [489, 530, '20.00'],
    [171, 510, '** TOTAL TRANSACCIONES EN US$ DOLAR **'], [489, 510, '20.00'], [560, 510, '0.00'],
  ]
  const stream = cells.map(([x, y, text]) => `BT /F1 8 Tf ${x} ${y} Td (${text}) Tj ET`).join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 650 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ]
  let pdf = '%PDF-1.4\n'; const offsets = [0]
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n` })
  const start = Buffer.byteLength(pdf)
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(pdf)
}

async function main() {
  assert.ok(process.env.REGISTRY_DB_HOST, 'An isolated MariaDB registry is required')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-contract-'))
  process.env.PARSING_DATA_DIR = dir
  const { app } = require('../server')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const headers = process.env.API_KEY ? { 'x-api-key': process.env.API_KEY } : {}
  async function parse(buffer, fileName, selectors) {
    const form = new FormData()
    form.set('file', new Blob([buffer]), fileName)
    for (const [key, value] of Object.entries(selectors)) form.set(key, typeof value === 'object' ? JSON.stringify(value) : value)
    const response = await fetch(`${url}/v1/parse`, { method: 'POST', headers, body: form })
    return { status: response.status, body: await response.json() }
  }
  try {
    const inventory = await (await fetch(`${url}/v1/modules`, { headers })).json()
    assert.ok(inventory.modules.find(m => m.id === 'bank-statement').templates.some(t => t.id === 'bsc-credit-pdf'))
    assert.ok(inventory.modules.some(m => m.id === 'receipt'))
    const csv = fs.readFileSync(path.join(__dirname, '../test/fixtures/popular-ahorro-177.csv'))
    const popular = await parse(csv, 'popular.csv', { module: 'bank-statement', template: 'popular-ahorro' })
    assert.equal(popular.status, 200, JSON.stringify(popular.body))
    assert.ok(popular.body.data.transactions.length > 0)
    const pdf = syntheticPdf()
    for (const selectors of [{ module: 'bank-statement', template: 'bsc-credit-pdf' }, { module: 'bank-statement' }, {}]) {
      const result = await parse(pdf, 'statement.pdf', selectors)
      assert.equal(result.status, 200, JSON.stringify(result.body))
      assert.equal(result.body.module, 'bank-statement')
      assert.equal(result.body.data.dueDate, '2026-08-18')
      assert.equal(result.body.needsReview, false, JSON.stringify(result.body.warnings))
      assert.deepEqual(result.body.data.transactions.map(t => [t.currency, t.amount]), [['DOP', -111.11], ['DOP', 500], ['USD', -20]])
      assert.equal(result.body.data.transactions[0].date, '2026-07-02')
      assert.equal(result.body.data.transactions[0].fecha, '02/07/2026')
      assert.equal(result.body.data.transactions[0].fecha_us, '07/02/2026')
    }
    const plain = path.join(dir, 'plain.pdf'), encrypted = path.join(dir, 'encrypted.pdf')
    fs.writeFileSync(plain, pdf)
    execFileSync('qpdf', ['--encrypt', 'test-password', 'owner-password', '256', '--', plain, encrypted])
    const locked = fs.readFileSync(encrypted)
    const wrong = await parse(locked, 'statement.pdf', { module: 'bank-statement', options: { password: 'wrong' } })
    assert.notEqual(wrong.status, 200)
    assert.equal(wrong.body.code, 'PDF_PASSWORD')
    const unlocked = await parse(locked, 'statement.pdf', { module: 'bank-statement', options: { password: 'test-password' } })
    assert.equal(unlocked.status, 200, JSON.stringify(unlocked.body))
    assert.equal(unlocked.body.data.transactions.length, 3)
    console.log('PASS: MariaDB inventory, CSV, forced/auto BSC PDF, DOP/USD signs/totals, request password and password rejection')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

if (require.main === module) main().then(() => process.exit(0), error => { console.error(error); process.exit(1) })
module.exports = { syntheticPdf }
