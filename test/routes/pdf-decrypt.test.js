'use strict'
/**
 * POST /pdf-decrypt — llavero de claves.
 * Los PDF de prueba se generan en el momento con qpdf (sin fixtures binarios
 * en el repo): un PDF mínimo válido, cifrado con la clave que cada caso necesita.
 */
const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.PARSING_DATA_DIR = ':memory:'
const { startApp, formData } = require('../helpers/app')

const MIN_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R/Size 4>>\n%%EOF\n'
)

let app, tmp, plain
const keysOriginal = {}

function encrypt(userPw) {
  const out = path.join(tmp, `enc-${Math.random().toString(36).slice(2)}.pdf`)
  // RC4 de 128 bits: es lo que usan los PDF de Scotiabank. qpdf sale con 3 ("con
  // advertencias") porque el PDF mínimo del test no trae xref; igual escribe el archivo.
  try {
    execFileSync('qpdf', ['--allow-weak-crypto', '--encrypt', userPw, 'owner-secret', '128', '--', plain, out], { stdio: 'ignore' })
  } catch (e) { if (e.status !== 3) throw e }
  return fs.readFileSync(out)
}

async function post(buf, name = 'x.pdf') {
  const res = await fetch(app.baseUrl + '/pdf-decrypt', { method: 'POST', body: formData(name, buf, 'application/pdf') })
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) }
}

before(async () => {
  for (const k of ['API_KEY', 'PDF_PWD', 'PDF_PASSWORDS']) keysOriginal[k] = process.env[k]
  delete process.env.API_KEY
  process.env.PDF_PWD = '' // vacío, no delete: dotenv no pisa lo ya definido y un .env local traería la clave real
  process.env.PDF_PASSWORDS = 'clave-uno, clave-dos ,clave-tres'
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfdec-test-'))
  plain = path.join(tmp, 'plain.pdf')
  fs.writeFileSync(plain, MIN_PDF)
  app = await startApp()
})

after(async () => {
  for (const [k, v] of Object.entries(keysOriginal)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  fs.rmSync(tmp, { recursive: true, force: true })
  await app.close()
})

describe('/pdf-decrypt', () => {
  test('un PDF sin cifrar vuelve igual, byte a byte', async () => {
    const r = await post(MIN_PDF)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('x-pdf-encrypted'), 'false')
    assert.deepEqual(r.body, MIN_PDF)
  })

  test('prueba el llavero y devuelve el PDF sin clave (segunda y tercera clave)', async () => {
    for (const [pw, idx] of [['clave-dos', '1'], ['clave-tres', '2']]) {
      const r = await post(encrypt(pw))
      assert.equal(r.status, 200, `clave ${pw}`)
      assert.equal(r.headers.get('x-pdf-encrypted'), 'true')
      assert.equal(r.headers.get('x-pdf-key-index'), idx)
      // la salida ya no está cifrada: qpdf --requires-password sale con 2 ("no cifrado")
      const out = path.join(tmp, 'out.pdf')
      fs.writeFileSync(out, r.body)
      assert.throws(() => execFileSync('qpdf', ['--requires-password', out], { stdio: 'ignore' }), (e) => e.status === 2)
    }
  })

  test('ninguna clave sirve → 422 PDF_PASSWORD_UNKNOWN, sin filtrar el llavero', async () => {
    const r = await post(encrypt('otra-clave'))
    assert.equal(r.status, 422)
    const j = JSON.parse(r.body.toString())
    assert.equal(j.code, 'PDF_PASSWORD_UNKNOWN')
    assert.equal(j.tried, 3)
    assert.doesNotMatch(r.body.toString(), /clave-uno|clave-dos|clave-tres/)
  })

  test('PDF con clave de usuario vacía (cifrado de propietario) se abre sin llavero', async () => {
    const r = await post(encrypt(''))
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('x-pdf-encrypted'), 'true')
    assert.equal(r.headers.get('x-pdf-key-index'), null)
  })

  test('algo que no es un PDF → 422 NOT_A_PDF', async () => {
    const r = await post(Buffer.from('hola, no soy un pdf'))
    assert.equal(r.status, 422)
    assert.equal(JSON.parse(r.body.toString()).code, 'NOT_A_PDF')
  })
})
