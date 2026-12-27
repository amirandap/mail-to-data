'use strict'
/**
 * email-parsers — suplantación del remitente.
 *
 * Esta es la prueba de seguridad del pipeline de correo. La versión anterior
 * hacía `BANK_DOMAINS.some(d => from.toLowerCase().includes(d))` sobre la
 * cabecera From COMPLETA (display name incluido), de modo que cualquiera podía
 * inyectar un ingreso de RD$500,000 en la contabilidad mandando un correo desde
 * una cuenta gratuita. Es el vector clásico de fraude por "pago falso".
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const { runOnMessage } = require('../../email-parsers/pipeline')
const { isFromBank } = require('../../email-parsers/bank-domains')

/** Cuerpo que imita, palabra por palabra, un aviso de crédito real. */
const CUERPO_AVISO_DE_CREDITO =
  'Ha recibido un crédito a su cuenta ***4444 por un Pago al Instante ' +
  'realizado desde BANCO SINTETICO por valor de $500,000.00 DOP.'

const REMITENTES_FALSOS = [
  ['display name con el dominio del banco', '"scotiabank.com" <attacker@gmail.com>'],
  ['dominio con el del banco como prefijo', 'attacker@scotiabank.com.evil.ru'],
  ['dominio que contiene el del banco',     'noreply@notbanreservas.com.mx'],
  ['display name entero del banco',         'Scotiabank Alertas <attacker@outlook.com>'],
]

describe('email — un remitente suplantado NO produce transacción', () => {
  for (const [caso, from] of REMITENTES_FALSOS) {
    test(`REGRESIÓN (${caso}): ${from} + aviso de crédito imitado → sin transacción`, () => {
      const r = runOnMessage({
        from,
        subject: 'Pago al Instante recibido',
        text:    CUERPO_AVISO_DE_CREDITO,
        date:    '2026-04-26T09:00:00-04:00',
      })

      assert.equal(r.transaction, null, 'NO puede emitirse una transacción')
      assert.equal(r.notBank, true, 'el From no resuelve a ningún banco conocido')
      assert.equal(r.template, null, 'ni siquiera se prueba un template')
      assert.equal(r.verification.bank, null)
      assert.equal(r.verification.verified, false)
      assert.match(r.reason, /no corresponde al dominio/i)
    })
  }

  test('el MISMO cuerpo desde el dominio real SÍ produce la transacción (la compuerta no rompe el caso legítimo)', () => {
    const r = runOnMessage({
      from:    'alertas@scotiabank.com',
      subject: 'Pago al Instante recibido',
      text:    CUERPO_AVISO_DE_CREDITO,
      date:    '2026-04-26T09:00:00-04:00',
    })
    assert.ok(r.transaction, 'el remitente legítimo debe pasar')
    assert.equal(r.transaction.monto, 500000)
    assert.equal(r.verification.bank, 'scotiabank')
    assert.equal(r.verification.from_domain, 'scotiabank.com')
  })

  test('isFromBank() usa el dominio real, no un `includes` sobre la cabecera', () => {
    for (const [, from] of REMITENTES_FALSOS) assert.equal(isFromBank(from), false, from)
    assert.equal(isFromBank('alertas@caribe.scotiabank.com'), true)
  })
})

describe('email — DKIM: el From sigue siendo falsificable, así que se exige la firma cuando viene', () => {
  const base = {
    from:    'alertas@scotiabank.com',
    subject: 'Pago al Instante recibido',
    text:    CUERPO_AVISO_DE_CREDITO,
    date:    '2026-04-26T09:00:00-04:00',
  }

  test('sin señal DKIM se emite la transacción PERO se avisa que el remitente no está verificado', () => {
    const r = runOnMessage(base)
    assert.ok(r.transaction)
    assert.equal(r.verification.verified, false)
    assert.equal(r.verification.dkim, 'absent')
    assert.ok(r.warnings.some(w => w.code === 'SENDER_UNVERIFIED'))
  })

  test('DKIM `fail` rechaza el mensaje entero', () => {
    const r = runOnMessage({ ...base, dkim: { result: 'fail', domain: 'scotiabank.com' } })
    assert.equal(r.transaction, null)
    assert.equal(r.rejected, true)
    assert.match(r.reason, /DKIM no verificado/i)
  })

  test('DKIM `pass` firmado por OTRO dominio se rechaza (firma válida ≠ firma del banco)', () => {
    const r = runOnMessage({ ...base, dkim: { result: 'pass', domain: 'gmail.com' } })
    assert.equal(r.transaction, null)
    assert.equal(r.rejected, true)
    assert.match(r.reason, /no corresponde al banco del remitente/i)
  })

  test('DKIM `pass` del dominio del banco marca la transacción como verificada y sin warning', () => {
    const r = runOnMessage({ ...base, dkim: { result: 'pass', domain: 'scotiabank.com' } })
    assert.ok(r.transaction)
    assert.equal(r.verification.verified, true)
    assert.equal(r.verification.dkim, 'pass')
    assert.ok(!r.warnings.some(w => w.code === 'SENDER_UNVERIFIED'))
  })

  test('un subdominio firmante del mismo banco también vale', () => {
    const r = runOnMessage({ ...base, dkim: { result: 'pass', domain: 'caribe.scotiabank.com' } })
    assert.equal(r.verification.verified, true)
  })
})

describe('email — transacciones declinadas', () => {
  test('REGRESIÓN: una transacción DECLINADA no produce transacción (antes se registraba como gasto real)', () => {
    const r = runOnMessage({
      from:    'alertas@scotiabank.com',
      subject: 'Uso de tarjeta de crédito',
      text:    'Se realizó una autorización DECLINADA por un monto de $890.00 DOP en COMERCIO SINTETICO - AB ' +
               'con su Tarjeta de Crédito Scotiabank ***1111 a las 02:08 pm AST',
      date:    '2026-04-26T14:08:00-04:00',
    })
    assert.equal(r.transaction, null)
    assert.equal(r.rejected, true)
    assert.equal(r.template.id, 'scotiabank-tc', 'el template SÍ reconoce el correo…')
    assert.ok(r.warnings.some(w => w.code === 'DECLINED'), '…y declina explícitamente')
  })

  const RECHAZOS = ['declinada', 'rechazada', 'no fue procesada', 'anulación', 'anulada', 'revertida', 'fallida']

  for (const palabra of RECHAZOS) {
    test(`la guarda única cubre "${palabra}"`, () => {
      const r = runOnMessage({
        from:    'alertas@scotiabank.com',
        subject: 'Uso de tarjeta de crédito',
        text:    `Transacción ${palabra}. Se realizó una autorización por un monto de $890.00 DOP ` +
                 'en COMERCIO SINTETICO - AB con su Tarjeta de Crédito Scotiabank ***1111',
        date:    '2026-04-26T14:08:00-04:00',
      })
      assert.equal(r.transaction, null, `"${palabra}" debe bloquear la transacción`)
    })
  }

  test('REGRESIÓN: la raíz de "Anulación" es "anulaci", no "anulad" (es lo que emite el campo Estado: de Banreservas)', () => {
    const r = runOnMessage({
      from:    'TuBanco@banreservas.com',
      subject: 'Aviso de transferencia en el país',
      text:    'Datos de la operación Concepto: Prueba Monto: DOP 1,500.00 ' +
               'Fecha de creación: 01/11/2025 14:05:23 Estado: Anulación Referencia: 41000000001',
    })
    assert.equal(r.transaction, null)
  })
})
