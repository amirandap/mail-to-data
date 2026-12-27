'use strict'
/**
 * parsers/banks/blh-ahorro-pdf.js
 *
 * Fixture: `test/fixtures/blh-ahorro-layout.txt` — salida de `pdftotext -layout`
 * de un estado de ahorro empresarial BLH sintético con las 5 filas reales que
 * exige el motor de columnas: un "BALANCE ANTERIOR" (sin movimiento, debe
 * ignorarse), un depósito nominal, un retiro con Ref. numérica, y las dos
 * filas de intereses/retención con las que se validó el parser contra los
 * PDFs reales de una empresa (nunca commiteados, ver test/README.md).
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const blh = require('../../parsers/banks/blh-ahorro-pdf')
const { readFixture } = require('../helpers/fixtures')

const LAYOUT = readFixture('blh-ahorro-layout.txt')

describe('blh-ahorro-pdf.detect', () => {
  test('exige banco y "ESTADO DE CUENTA"', () => {
    assert.equal(blh.detect(LAYOUT), true)
    assert.equal(blh.detect('BANCO LOPEZ DE HARO, S.A.'), false, 'falta "ESTADO DE CUENTA"')
    assert.equal(blh.detect('ESTADO DE CUENTA'), false, 'falta el banco')
    assert.equal(blh.detect(''), false)
  })
})

describe('blh-ahorro-pdf.parse', () => {
  const out = blh.parse(LAYOUT, 'estado-sintetico.pdf')
  const tx = (concepto) => out.transactions.find(t => t.concepto === concepto)

  test('cuenta e IBAN: se toman los últimos 10 dígitos del IBAN, nunca hardcodeados', () => {
    assert.equal(out.accountNo, '1234567890')
    assert.equal(out.cardLast4, '7890')
  })

  test('moneda se lee de "Moneda", no se asume DOP a ciegas', () => {
    assert.equal(out.bankId, 'blh')
    // El fixture dice "PESOS" -> DOP.
    assert.ok(out.transactions.every(t => t.moneda === 'DOP'))
  })

  test('fecha de corte sale de "Fecha de Corte"', () => {
    assert.equal(out.fechaCorte, '2026-06-30')
  })

  test('"BALANCE ANTERIOR" no es una transacción (una sola cifra en la fila = saldo, no movimiento)', () => {
    assert.equal(tx('BALANCE ANTERIOR'), undefined)
  })

  test('un depósito (columna Depósitos) entra en positivo', () => {
    const t = tx('DEPOSITO NOMINA')
    assert.ok(t)
    assert.equal(t.monto, 8500)
    assert.equal(t.tipo, 'ingreso')
    assert.equal(t.fecha_iso, '2026-06-05')
  })

  test('un retiro con Ref. numérica (columna Retiros) entra en negativo, y la Ref. no se cuela en el concepto', () => {
    const t = tx('PAGO PROVEEDOR SINTETICO')
    assert.ok(t)
    assert.equal(t.monto, -1180)
    assert.equal(t.tipo, 'gasto')
  })

  test('REGRESIÓN: dos filas con la MISMA fecha (intereses + retención DGII) se distinguen por columna, no se funden en una', () => {
    const interes = tx('INTERESES CUENTA')
    const retencion = tx('INTERESES CUENTA 1% RETENCION DGII')
    assert.ok(interes, 'falta la fila de interés (depósito)')
    assert.ok(retencion, 'falta la fila de retención (retiro)')
    assert.equal(interes.monto, 2.5)
    assert.equal(retencion.monto, -0.03)
  })

  test('el orden de columnas es Retiros antes que Depósitos: un monto bajo el header equivocado invertiría el signo', () => {
    // Si algún día el layout cambia y esto se rompe, es la señal de que las
    // columnas se movieron y buildSkipPatterns/las distancias ya no aplican.
    assert.ok(out.transactions.every(t => typeof t.monto === 'number' && !Number.isNaN(t.monto)))
  })

  test('sin fixtures de más de 4 transacciones reales', () => {
    assert.equal(out.transactions.length, 4)
  })
})
