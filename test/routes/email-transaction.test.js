'use strict'
/**
 * POST /email-transaction.
 *
 * La regresión central: la ruta sólo comprobaba veracidad
 * (`if (!from || !subject || …)`), así que `{"from": 12345}` —JSON
 * perfectamente válido— pasaba la guarda y reventaba más abajo con
 * `TypeError: fromAddr.toLowerCase is not a function`, o sea un 500 por un
 * error del cliente.
 *
 * Y la semántica de estado: "no reconocido" es un RESULTADO válido de
 * clasificación → 200 con `matched: false`. Sólo "reconocido pero roto" es 422.
 */

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')

const { startApp, req } = require('../helpers/app')
const { EMAIL_HAPPY_PATH } = require('../helpers/fixtures')

let app
before(async () => { app = await startApp() })
after(async () => { await app.close() })

/** POST /email-transaction con un cuerpo JSON arbitrario. */
function post(body) {
  return req(app.baseUrl, '/email-transaction', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const CORREO_VALIDO = (() => {
  const fx = EMAIL_HAPPY_PATH['scotiabank-tc']
  return { from: fx.from, subject: fx.subject, text: fx.text, date: fx.date }
})()

describe('POST /email-transaction — validación de campos', () => {
  test('REGRESIÓN: {"from": 12345} → 422, no 500 (antes: TypeError fromAddr.toLowerCase is not a function)', async () => {
    const r = await post({ from: 12345, subject: 'x', text: 'y' })
    assert.equal(r.status, 422, `se esperaba 422, llegó ${r.status}: ${r.raw.slice(0, 200)}`)
    assert.equal(r.body.code, 'INVALID_FIELD')
    assert.match(r.body.error, /Invalid field "from"/)
    assert.match(r.body.error, /expected a string, got number/)
  })

  test('cualquier campo con el tipo equivocado da 422 nombrando el campo', async () => {
    const casos = [
      [{ from: 'a@scotiabank.com', subject: [], text: 'y' },              'subject'],
      [{ from: 'a@scotiabank.com', subject: 'x', text: { a: 1 } },        'text'],
      [{ from: 'a@scotiabank.com', subject: 'x', text: 'y', html: 42 },   'html'],
      [{ from: 'a@scotiabank.com', subject: 'x', text: 'y', date: [] },   'date'],
      [{ from: true, subject: 'x', text: 'y' },                           'from'],
    ]
    for (const [body, campo] of casos) {
      const r = await post(body)
      assert.equal(r.status, 422, `${campo}: llegó ${r.status}`)
      assert.match(r.body.error, new RegExp(`Invalid field "${campo}"`))
    }
  })

  test('los campos obligatorios que faltan dan 422', async () => {
    assert.equal((await post({ subject: 'x', text: 'y' })).status, 422)
    assert.equal((await post({ from: 'a@scotiabank.com', text: 'y' })).status, 422)
  })

  test('sin `text` ni `html` da 422: hace falta al menos un cuerpo', async () => {
    const r = await post({ from: 'alertas@scotiabank.com', subject: 'x' })
    assert.equal(r.status, 422)
    assert.match(r.body.error, /text\/html/)
  })

  test('un array JSON llega a la ruta y da 422 con INVALID_BODY', async () => {
    const r = await post('[]')
    assert.equal(r.status, 422)
    assert.equal(r.body.code, 'INVALID_BODY')
  })

  test('un escalar JSON lo rechaza el body-parser con 400 (strict mode), y también en JSON', async () => {
    for (const body of ['"cadena"', '123', 'null']) {
      const r = await post(body)
      assert.equal(r.status, 400, `${body}: llegó ${r.status}`)
      assert.match(r.contentType, /application\/json/, 'nunca HTML')
      assert.equal(r.parseError, null)
    }
  })

  test('un JSON sintácticamente inválido da 400 en JSON, no 500', async () => {
    const r = await post('{"from": ')
    assert.ok(r.status >= 400 && r.status < 500, `llegó ${r.status}`)
    assert.match(r.contentType, /application\/json/)
  })

  test('un campo que excede su techo da 422 (el cuerpo admite 1 MB: sin techos por campo, un subject de 1 MB llega a los regex)', async () => {
    const r = await post({ from: 'alertas@scotiabank.com', subject: 'x'.repeat(2001), text: 'y' })
    assert.equal(r.status, 422)
    assert.match(r.body.error, /2000-character limit/)
  })

  test('un `dkim` mal formado da 422 nombrando el subcampo', async () => {
    const conResultadoInvalido = await post({ ...CORREO_VALIDO, dkim: { result: 'quizas' } })
    assert.equal(conResultadoInvalido.status, 422)
    assert.match(conResultadoInvalido.body.error, /dkim\.result/)

    const noObjeto = await post({ ...CORREO_VALIDO, dkim: 'pass' })
    assert.equal(noObjeto.status, 422)
    assert.match(noObjeto.body.error, /dkim/)
  })
})

describe('POST /email-transaction — semántica de estado', () => {
  test('un correo reconocido devuelve 200 con la transacción', async () => {
    const r = await post(CORREO_VALIDO)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.matched, true)
    assert.equal(r.body.template.id, 'scotiabank-tc')
    assert.equal(r.body.transaction.monto, -890)
    assert.ok(r.body.verification, 'la respuesta declara el estado de verificación del remitente')
  })

  test('REGRESIÓN: un remitente suplantado da 200 con matched:false y SENDER_NOT_A_BANK, sin transacción', async () => {
    const r = await post({
      ...CORREO_VALIDO,
      from: '"scotiabank.com" <attacker@gmail.com>',
    })
    assert.equal(r.status, 200, '"no es un banco" es un resultado de clasificación, no un error')
    assert.equal(r.body.matched, false)
    assert.equal(r.body.code, 'SENDER_NOT_A_BANK')
    assert.equal(r.body.transaction, null)
    assert.equal(r.body.verification.bank, null)
    assert.equal(r.body.verification.from_domain, 'gmail.com')
  })

  test('un correo de un banco que ningún template reconoce da 200 + NO_TEMPLATE_MATCHED', async () => {
    const r = await post({
      from: 'alertas@scotiabank.com',
      subject: 'Su estado de cuenta ya está disponible',
      text: 'Ingrese a la banca en línea para consultarlo.',
    })
    assert.equal(r.status, 200)
    assert.equal(r.body.matched, false)
    assert.equal(r.body.code, 'NO_TEMPLATE_MATCHED')
  })

  test('una transacción declinada da 200 + TEMPLATE_DECLINED, con el template identificado', async () => {
    const r = await post({
      ...CORREO_VALIDO,
      text: CORREO_VALIDO.text.replace('una autorización', 'una autorización DECLINADA'),
    })
    assert.equal(r.status, 200)
    assert.equal(r.body.matched, false)
    assert.equal(r.body.code, 'TEMPLATE_DECLINED')
    assert.equal(r.body.template.id, 'scotiabank-tc')
    assert.equal(r.body.transaction, null)
  })

  test('DKIM fallido da 200 + SENDER_NOT_VERIFIED', async () => {
    const r = await post({ ...CORREO_VALIDO, dkim: { result: 'fail', domain: 'scotiabank.com' } })
    assert.equal(r.status, 200)
    assert.equal(r.body.code, 'SENDER_NOT_VERIFIED')
    assert.equal(r.body.transaction, null)
  })

  test('sin DKIM la respuesta trae el warning SENDER_UNVERIFIED', async () => {
    const r = await post(CORREO_VALIDO)
    assert.ok(r.body.warnings.some(w => w.code === 'SENDER_UNVERIFIED'))
    assert.equal(r.body.verification.verified, false)
  })

  test('con DKIM pass del banco, la transacción sale verificada y sin ese warning', async () => {
    const r = await post({ ...CORREO_VALIDO, dkim: { result: 'pass', domain: 'scotiabank.com' } })
    assert.equal(r.body.matched, true)
    assert.equal(r.body.verification.verified, true)
    assert.ok(!(r.body.warnings || []).some(w => w.code === 'SENDER_UNVERIFIED'))
  })

  test('un cuerpo HTML también se acepta y produce la misma transacción', async () => {
    const r = await post({
      from: CORREO_VALIDO.from,
      subject: CORREO_VALIDO.subject,
      html: `<html><body><p>${CORREO_VALIDO.text}</p></body></html>`,
      date: CORREO_VALIDO.date,
    })
    assert.equal(r.status, 200)
    assert.equal(r.body.matched, true)
    assert.equal(r.body.transaction.monto, -890)
  })

  test('REGRESIÓN: un monto oculto por CSS no gana sobre el visible', async () => {
    const r = await post({
      from: CORREO_VALIDO.from,
      subject: CORREO_VALIDO.subject,
      html: '<div style="display:none">monto de $99,999.00 DOP</div>' +
            `<p>${CORREO_VALIDO.text}</p>`,
      date: CORREO_VALIDO.date,
    })
    assert.equal(r.body.transaction.monto, -890, 'el correo mostraba 890 y se registraba 99.999')
  })

  test('los nueve templates responden 200 con transacción desde HTTP', async () => {
    for (const [id, fx] of Object.entries(EMAIL_HAPPY_PATH)) {
      const r = await post({ from: fx.from, subject: fx.subject, text: fx.text, date: fx.date })
      assert.equal(r.status, 200, `${id}: ${r.raw.slice(0, 200)}`)
      assert.equal(r.body.matched, true, `${id} no casó: ${r.body.code} ${r.body.reason || ''}`)
      assert.equal(r.body.template.id, id)
      assert.equal(r.body.transaction.monto, fx.expect.monto)
    }
  })
})
