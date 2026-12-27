'use strict'
/**
 * email-parsers/_helpers — fechas.
 *
 * Dos bugs distintos:
 *   1. `parseFechaEs` no validaba el rango ni la existencia real: "31/13/2026"
 *      y "99/99/2026" pasaban tal cual y se propagaban a la contabilidad.
 *   2. `fechaFromDate` usaba `getDate()`/`getMonth()`, que son LOCALES al
 *      proceso. El contenedor corre en UTC y RD es AST (UTC−4) todo el año, así
 *      que una transacción de las 23:00 AST se registraba al día siguiente.
 *      Cuatro de los nueve templates dependen exclusivamente de `msg.date`, de
 *      modo que TODA la franja de 20:00 a 23:59 AST —hora pico de tarjeta—
 *      caía en el día equivocado.
 *
 * `process.env.TZ = 'UTC'` reproduce el contenedor: es la condición bajo la que
 * el bug se manifiesta, así que sin ella la prueba no probaría nada.
 */

process.env.TZ = 'UTC'

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const h = require('../../email-parsers/templates/_helpers')
const { runOnMessage } = require('../../email-parsers/pipeline')

describe('_helpers.parseFechaEs — fechas imposibles', () => {
  test('REGRESIÓN: parseFechaEs("31/13/2026") === null (mes 13 pasaba tal cual)', () => {
    assert.equal(h.parseFechaEs('31/13/2026'), null)
  })

  test('REGRESIÓN: parseFechaEs("99/99/2026") === null', () => {
    assert.equal(h.parseFechaEs('99/99/2026'), null)
  })

  test('rechaza días que no existen en ese mes', () => {
    assert.equal(h.parseFechaEs('31/02/2026'), null, '31 de febrero')
    assert.equal(h.parseFechaEs('30/02/2024'), null, '30 de febrero en año bisiesto')
    assert.equal(h.parseFechaEs('31/04/2026'), null, '31 de abril')
    assert.equal(h.parseFechaEs('00/01/2026'), null, 'día 0')
  })

  test('acepta el 29 de febrero SÓLO en año bisiesto', () => {
    assert.ok(h.parseFechaEs('29/02/2024'))
    assert.equal(h.parseFechaEs('29/02/2026'), null)
  })

  test('rechaza años fuera de rango', () => {
    assert.equal(h.parseFechaEs('01/01/1899'), null)
    assert.equal(h.parseFechaEs('01/01/3000'), null)
  })

  test('formatos válidos dan las tres representaciones', () => {
    assert.deepEqual(h.parseFechaEs('26/04/2026'), {
      fecha: '26/04/2026', fecha_us: '04/26/2026', fecha_iso: '2026-04-26',
    })
    assert.deepEqual(h.parseFechaEs('26-04-2026'), {
      fecha: '26/04/2026', fecha_us: '04/26/2026', fecha_iso: '2026-04-26',
    })
    assert.deepEqual(h.parseFechaEs('26 de abril de 2026'), {
      fecha: '26/04/2026', fecha_us: '04/26/2026', fecha_iso: '2026-04-26',
    })
    assert.deepEqual(h.parseFechaEs('26 Abr 2026'), {
      fecha: '26/04/2026', fecha_us: '04/26/2026', fecha_iso: '2026-04-26',
    })
  })

  test('un mes escrito que no existe es null, no un mes inventado', () => {
    assert.equal(h.parseFechaEs('26 de brumario de 2026'), null)
    assert.equal(h.parseFechaEs(''), null)
    assert.equal(h.parseFechaEs(null), null)
  })

  test('el año de dos dígitos se expande a 20XX; el de tres se rechaza', () => {
    assert.equal(h.parseFechaEs('26/04/26').fecha_iso, '2026-04-26')
    assert.equal(h.parseFechaEs('26/04/206'), null)
  })
})

describe('_helpers.fechaFromDate — zona horaria dominicana, no la del proceso', () => {
  test('el proceso corre en UTC, igual que el contenedor', () => {
    assert.equal(new Date('2026-04-26T23:00:00-04:00').getUTCDate(), 27,
      'en UTC ese instante ya es día 27: es exactamente lo que rompía')
  })

  test('REGRESIÓN: fechaFromDate("2026-04-26T23:00:00-04:00") → día 26, no 27', () => {
    const f = h.fechaFromDate('2026-04-26T23:00:00-04:00')
    assert.equal(f.fecha_iso, '2026-04-26')
    assert.equal(f.fecha, '26/04/2026')
    assert.equal(f.fecha_us, '04/26/2026')
  })

  test('toda la franja 20:00–23:59 AST —hora pico de tarjeta— cae en el día correcto', () => {
    for (const hora of ['20:00', '21:30', '22:45', '23:59']) {
      const f = h.fechaFromDate(`2026-04-26T${hora}:00-04:00`)
      assert.equal(f.fecha_iso, '2026-04-26', `${hora} AST debe seguir siendo el 26`)
    }
  })

  test('la medianoche AST del día siguiente sí avanza el día', () => {
    assert.equal(h.fechaFromDate('2026-04-27T00:05:00-04:00').fecha_iso, '2026-04-27')
  })

  test('acepta Date y string, y devuelve null ante una fecha inválida', () => {
    assert.equal(h.fechaFromDate(new Date('2026-04-26T23:00:00-04:00')).fecha_iso, '2026-04-26')
    assert.equal(h.fechaFromDate('no es una fecha'), null)
    assert.equal(h.fechaFromDate(''), null)
    assert.equal(h.fechaFromDate(null), null)
  })

  test('la zona declarada es la del negocio', () => {
    assert.equal(h.TZ, 'America/Santo_Domingo')
  })
})

describe('email — la fecha del template llega hasta la transacción', () => {
  test('un consumo de las 23:00 AST se contabiliza el día 26 de punta a punta', () => {
    const r = runOnMessage({
      from:    'alertas@scotiabank.com',
      subject: 'Uso de tarjeta de crédito',
      text:    'Se realizó una autorización por un monto de $890.00 DOP en COMERCIO SINTETICO - AB ' +
               'con su Tarjeta de Crédito Scotiabank ***1111 a las 11:00 pm AST',
      date:    '2026-04-26T23:00:00-04:00',
    })
    assert.ok(r.transaction)
    assert.equal(r.transaction.fecha_iso, '2026-04-26')
  })

  test('una fecha imposible EN EL CUERPO no produce transacción con fecha inventada', () => {
    const r = runOnMessage({
      from:    'notificaciones@popularenlinea.com',
      subject: 'Notificacion de Consumo',
      text:    'Gracias por utilizar su TARJETA, terminada en 1234. ' +
               'RD$1,180.00 Peso dominicano 31/13/2026 COMERCIO SINTETICO Aprobada',
      // sin `date`: no hay red de seguridad de la que tirar
    })
    assert.equal(r.transaction, null)
    assert.ok(r.warnings.some(w => w.code === 'DATE_MISSING'))
  })

  test('con una fecha imposible en el cuerpo PERO `date` válida, se usa `date`', () => {
    const r = runOnMessage({
      from:    'notificaciones@popularenlinea.com',
      subject: 'Notificacion de Consumo',
      text:    'Gracias por utilizar su TARJETA, terminada en 1234. ' +
               'RD$1,180.00 Peso dominicano 31/13/2026 COMERCIO SINTETICO Aprobada',
      date:    '2026-04-26T23:00:00-04:00',
    })
    assert.ok(r.transaction)
    assert.equal(r.transaction.fecha_iso, '2026-04-26')
  })
})
