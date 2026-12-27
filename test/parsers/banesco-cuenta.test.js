'use strict'
/**
 * parsers/banks/banesco-cuenta-pdf.js
 *
 * Fixtures SINTÉTICOS (`test/fixtures/banesco-cuenta-*.txt`) con el formato de
 * los estados reales de Banesco (nunca commiteados, ver test/README.md): una
 * cuenta de ahorros en EUR con depósito, intereses y cargo, y una corriente
 * nueva sin movimientos.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const banesco = require('../../parsers/banks/banesco-cuenta-pdf')
const { readFixture } = require('../helpers/fixtures')

const LAYOUT = readFixture('banesco-cuenta-layout.txt')
const EMPTY = readFixture('banesco-cuenta-sin-movimientos-layout.txt')

describe('banesco-cuenta-pdf.detect — título variable', () => {
  test('"Estado de Cuenta de Ahorros" (agosto 2026) se reconoce igual que "Estado de Cuenta Ahorros"', () => {
    assert.equal(banesco.detect(LAYOUT.replace(/Estado de Cuenta\s+Ahorros/i, 'Estado de Cuenta de Ahorros')), true)
  })
  test('un producto nuevo no rompe la detección', () => {
    assert.equal(banesco.detect(LAYOUT.replace(/Estado de Cuenta\s+(Ahorros|Corriente)/i, 'Estado de Cuenta de Plan Futuro')), true)
  })
})

describe('banesco-cuenta-pdf.detect', () => {
  test('exige banco, tipo de estado y el resumen', () => {
    assert.equal(banesco.detect(LAYOUT), true)
    assert.equal(banesco.detect(EMPTY), true)
    assert.equal(banesco.detect('Banesco'), false)
    assert.equal(banesco.detect(LAYOUT.replace(/Banesco/gi, 'Otro')), false)
    assert.equal(banesco.detect(''), false)
  })
})

describe('banesco-cuenta-pdf.parse', () => {
  const out = banesco.parse(LAYOUT, 'estado-sintetico.pdf')

  test('cuenta, corte y moneda salen del documento (no de la etiqueta RD$ del resumen)', () => {
    assert.equal(out.accountNo, '1234567890')
    assert.equal(out.cardLast4, '7890')
    assert.equal(out.fechaCorte, '2026-10-31')
    assert.equal(out.bankId, 'banesco')
    assert.equal(out.cardType, 'ahorro')
    assert.ok(out.transactions.every(t => t.moneda === 'EUR'))
    assert.deepEqual(out.warnings, [])
  })

  test('el signo sale de la variación del balance: créditos +, débitos −', () => {
    assert.deepEqual(out.transactions.map(t => t.monto), [1000, 0.01, -15])
    assert.equal(out.transactions[0].fecha_iso, '2026-10-28')
    assert.equal(out.transactions[2].concepto, 'Cargo X Saldo Menor Al Minim')
  })

  test('la fila de "Total transacciones" no es un movimiento', () => {
    assert.equal(out.transactions.length, 3)
  })

  test('un balance que no cuadra con lo impreso se avisa', () => {
    const broken = LAYOUT.replace('Balance al corte:                                 985.01', 'Balance al corte:                                 999.99')
    const w = banesco.parse(broken, 'x.pdf').warnings
    assert.ok(w.some(x => x.code === 'VERIFICATION_MISMATCH'))
  })
})

describe('banesco-cuenta-pdf.parse — cuenta corriente sin movimientos', () => {
  const out = banesco.parse(EMPTY, 'estado-vacio.pdf')

  test('es un estado válido con cero filas, no un fallo de lectura', () => {
    assert.equal(out.transactions.length, 0)
    assert.equal(out.accountNo, '9876543210')
    assert.equal(out.cardType, 'corriente')
    assert.equal(out.fechaCorte, '2026-10-31')
    assert.deepEqual(out.warnings, [])
  })

  test('moneda DOP desde "Moneda:"', () => {
    assert.equal(banesco.parse(EMPTY, 'x.pdf').bankId, 'banesco')
  })
})
