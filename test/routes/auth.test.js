'use strict'
/**
 * Autenticación por `x-api-key`.
 *
 * `config.API_KEY` es un getter sobre `process.env`, a propósito: el secreto se
 * puede rotar en caliente y una prueba puede inyectarlo. Eso es lo que permite
 * ejercitar aquí los tres casos sin levantar tres procesos.
 *
 * La comparación hashea AMBOS lados a 32 bytes antes de `timingSafeEqual`, de
 * modo que una clave de longitud distinta NO lanza (`timingSafeEqual` exige
 * buffers del mismo tamaño: sin el hash, una clave más corta producía un 500 y
 * además filtraba la longitud de la clave real).
 */

const { test, describe, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

const { startApp, req } = require('../helpers/app')

const CLAVE = 'clave-de-prueba-0123456789abcdef'
let app, apiKeyOriginal

before(async () => {
  apiKeyOriginal = process.env.API_KEY
  app = await startApp()
})

after(async () => {
  if (apiKeyOriginal === undefined) delete process.env.API_KEY
  else process.env.API_KEY = apiKeyOriginal
  await app.close()
})

beforeEach(() => { process.env.API_KEY = CLAVE })

describe('auth — con API_KEY configurada', () => {
  test('sin cabecera x-api-key → 401', async () => {
    const r = await req(app.baseUrl, '/pipeline/templates')
    assert.equal(r.status, 401)
    assert.match(r.contentType, /application\/json/)
    assert.match(r.body.error, /x-api-key/)
  })

  test('con la clave correcta → 200', async () => {
    const r = await req(app.baseUrl, '/pipeline/templates', { headers: { 'x-api-key': CLAVE } })
    assert.equal(r.status, 200)
    assert.ok(r.body.count > 0)
  })

  test('REGRESIÓN: una clave de LONGITUD DISTINTA da 401, sin que timingSafeEqual lance un 500', async () => {
    for (const intento of ['x', 'corta', CLAVE + 'demasiado-larga', '']) {
      const r = await req(app.baseUrl, '/pipeline/templates', { headers: { 'x-api-key': intento } })
      assert.equal(r.status, 401, `clave "${intento}" (${intento.length} chars) debe dar 401, no 500`)
      assert.notEqual(r.status, 500, 'timingSafeEqual exige buffers del mismo tamaño: se hashean ambos lados')
    }
  })

  test('una clave de la MISMA longitud pero distinta también da 401', async () => {
    const misma = 'clave-de-prueba-0123456789abcdeF'
    assert.equal(misma.length, CLAVE.length)
    const r = await req(app.baseUrl, '/pipeline/templates', { headers: { 'x-api-key': misma } })
    assert.equal(r.status, 401)
  })

  test('/health sigue abierto: un orquestador no necesita la clave', async () => {
    const r = await req(app.baseUrl, '/health')
    assert.equal(r.status, 200)
    assert.equal(r.body.status, 'ok')
  })

  test('la auth se aplica a TODAS las rutas, no sólo a las de subida', async () => {
    for (const ruta of ['/pipeline/templates', '/email-transaction/templates', '/schemas/bank-statement', '/no-existe']) {
      const r = await req(app.baseUrl, ruta)
      assert.equal(r.status, 401, `${ruta} debe exigir la clave`)
    }
  })

  test('el 404 autenticado sigue siendo JSON', async () => {
    const r = await req(app.baseUrl, '/no-existe', { headers: { 'x-api-key': CLAVE } })
    assert.equal(r.status, 404)
    assert.match(r.contentType, /application\/json/)
    assert.equal(r.parseError, null)
  })

  test('rotar la clave en caliente surte efecto (config.API_KEY es un getter)', async () => {
    process.env.API_KEY = 'otra-clave-completamente-distinta'
    const vieja = await req(app.baseUrl, '/pipeline/templates', { headers: { 'x-api-key': CLAVE } })
    const nueva = await req(app.baseUrl, '/pipeline/templates', { headers: { 'x-api-key': 'otra-clave-completamente-distinta' } })
    assert.equal(vieja.status, 401)
    assert.equal(nueva.status, 200)
  })
})

describe('auth — sin API_KEY (despliegue de desarrollo, sólo loopback)', () => {
  test('sin clave configurada la petición pasa: el fail-closed vive en el arranque, no aquí', async () => {
    delete process.env.API_KEY
    const r = await req(app.baseUrl, '/pipeline/templates')
    assert.equal(r.status, 200, 'assertSecureDeployment() impide este estado fuera de loopback')
  })
})

describe('auth administrativa — x-admin-key falla CERRADO', () => {
  test('sin ADMIN_API_KEY configurada, recargar templates da 403 (no queda abierto)', async () => {
    const adminOriginal = process.env.ADMIN_API_KEY
    delete process.env.ADMIN_API_KEY
    try {
      const r = await req(app.baseUrl, '/pipeline/templates/reload', {
        method: 'POST', headers: { 'x-api-key': CLAVE },
      })
      assert.equal(r.status, 403)
      assert.equal(r.body.code, 'ADMIN_KEY_NOT_CONFIGURED')
    } finally {
      if (adminOriginal === undefined) delete process.env.ADMIN_API_KEY
      else process.env.ADMIN_API_KEY = adminOriginal
    }
  })

  test('con ADMIN_API_KEY configurada pero sin cabecera, 403; con la cabecera correcta, 200', async () => {
    const adminOriginal = process.env.ADMIN_API_KEY
    process.env.ADMIN_API_KEY = 'clave-admin-de-prueba'
    try {
      const sin = await req(app.baseUrl, '/pipeline/templates/reload', {
        method: 'POST', headers: { 'x-api-key': CLAVE },
      })
      assert.equal(sin.status, 403)
      assert.equal(sin.body.code, 'ADMIN_KEY_REQUIRED')

      const con = await req(app.baseUrl, '/pipeline/templates/reload', {
        method: 'POST',
        headers: { 'x-api-key': CLAVE, 'x-admin-key': 'clave-admin-de-prueba' },
      })
      assert.equal(con.status, 200)
      assert.equal(con.body.ok, true)
      assert.ok(con.body.count > 0)
    } finally {
      if (adminOriginal === undefined) delete process.env.ADMIN_API_KEY
      else process.env.ADMIN_API_KEY = adminOriginal
    }
  })

  test('una clave de admin de longitud distinta da 403, no un crash', async () => {
    const adminOriginal = process.env.ADMIN_API_KEY
    process.env.ADMIN_API_KEY = 'clave-admin-de-prueba'
    try {
      const r = await req(app.baseUrl, '/pipeline/templates/reload', {
        method: 'POST', headers: { 'x-api-key': CLAVE, 'x-admin-key': 'x' },
      })
      assert.equal(r.status, 403)
    } finally {
      if (adminOriginal === undefined) delete process.env.ADMIN_API_KEY
      else process.env.ADMIN_API_KEY = adminOriginal
    }
  })
})
