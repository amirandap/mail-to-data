'use strict'
/**
 * GET /health y el 404 global.
 *
 * El 404 es una regresión con nombre: sin el handler explícito, Express
 * responde una ruta mal escrita con una PÁGINA HTML, y todo cliente que haga
 * `await response.json()` revienta con un SyntaxError en vez de ver el 404.
 */

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')

const { startApp, req } = require('../helpers/app')

let app

before(async () => { app = await startApp() })
after(async () => { await app.close() })

describe('GET /health', () => {
  test('devuelve 200 con el contrato exacto', async () => {
    const r = await req(app.baseUrl, '/health')
    assert.equal(r.status, 200)
    assert.match(r.contentType, /application\/json/)
    assert.deepEqual(Object.keys(r.body).sort(), ['service', 'status', 'version'])
    assert.equal(r.body.status, 'ok')
    assert.equal(r.body.service, 'mail-to-data')
    assert.equal(r.body.version, require('../../package.json').version)
  })

  test('el healthcheck del contenedor lo consume tal cual', async () => {
    // El HEALTHCHECK del Dockerfile sólo mira statusCode === 200.
    const res = await fetch(`${app.baseUrl}/health`)
    assert.equal(res.status, 200)
  })

  test('/health está fuera del rate limit (un caller ruidoso no puede tirar el healthcheck)', async () => {
    const r = await req(app.baseUrl, '/health')
    assert.equal(r.headers.get('ratelimit'), null)
    assert.equal(r.headers.get('ratelimit-limit'), null)
  })
})

describe('404 — siempre JSON', () => {
  test('REGRESIÓN: una ruta inexistente devuelve 404 en JSON, no la página HTML de Express', async () => {
    const r = await req(app.baseUrl, '/no-existe')
    assert.equal(r.status, 404)
    assert.match(r.contentType, /application\/json/, 'el HTML de Express rompía response.json()')
    assert.equal(r.parseError, null, `el cuerpo debe ser JSON parseable: ${r.raw.slice(0, 120)}`)
    assert.match(r.body.error, /Not found: GET \/no-existe/)
    assert.ok(!/<!DOCTYPE|<html|<pre>/i.test(r.raw), `llegó HTML: ${r.raw.slice(0, 120)}`)
  })

  test('también con POST y con rutas anidadas', async () => {
    const post = await req(app.baseUrl, '/tampoco/existe', { method: 'POST' })
    assert.equal(post.status, 404)
    assert.match(post.contentType, /application\/json/)
    assert.match(post.body.error, /Not found: POST/)
  })

  test('una subruta inexistente de un router montado también es JSON', async () => {
    const r = await req(app.baseUrl, '/pipeline/no-existe-esta-subruta')
    assert.equal(r.status, 404)
    assert.match(r.contentType, /application\/json/)
    assert.equal(r.parseError, null)
  })

  test('un template inexistente devuelve 404 con código estable', async () => {
    const r = await req(app.baseUrl, '/pipeline/templates/inventado')
    assert.equal(r.status, 404)
    assert.equal(r.body.code, 'TEMPLATE_NOT_FOUND')
  })

  test('GET /pipeline/templates/reload responde 405, no un 404 engañoso', async () => {
    const r = await req(app.baseUrl, '/pipeline/templates/reload')
    assert.equal(r.status, 405, 'sin esta ruta caería en el handler de :id y diría "Template not found: reload"')
    assert.equal(r.headers.get('allow'), 'POST')
    assert.equal(r.body.code, 'METHOD_NOT_ALLOWED')
  })
})

describe('GET /pipeline/templates — proyección explícita', () => {
  test('lista los templates sin filtrar configuración interna del motor', async () => {
    const r = await req(app.baseUrl, '/pipeline/templates')
    assert.equal(r.status, 200)
    assert.ok(r.body.count > 0)
    for (const t of r.body.templates) {
      assert.ok(t.id && t.name)
      assert.equal(t.parser, undefined, '`parser` es configuración interna: no se expone')
      assert.equal(typeof t.priority, 'number', '`priority` SÍ se expone: gobierna la detección')
      assert.ok('engine' in t)
    }
  })
})

describe('GET /email-transaction/templates', () => {
  test('lista las nueve plantillas de correo', async () => {
    const r = await req(app.baseUrl, '/email-transaction/templates')
    assert.equal(r.status, 200)
    assert.equal(r.body.count, 9)
  })

  test('permite inspeccionar una sola plantilla', async () => {
    const r = await req(app.baseUrl, '/email-transaction/templates/scotiabank-tc')
    assert.equal(r.status, 200)
    assert.equal(r.body.id, 'scotiabank-tc')
    assert.equal(r.body.banco, 'Scotiabank')
  })

  test('una plantilla inexistente da 404 JSON', async () => {
    const r = await req(app.baseUrl, '/email-transaction/templates/inventada')
    assert.equal(r.status, 404)
    assert.equal(r.body.code, 'TEMPLATE_NOT_FOUND')
  })
})
