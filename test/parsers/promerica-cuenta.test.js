'use strict'
/**
 * parsers/banks/promerica-cuenta-pdf.js
 *
 * Fixture: `test/fixtures/promerica-cuenta-layout.txt` — salida de
 * `pdftotext -layout` SINTÉTICA con el formato de los estados reales de Banco
 * Promerica (nunca commiteados, ver test/README.md): un crédito, una
 * transferencia con descripción en dos líneas, un retiro y un cargo.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const promerica = require('../../parsers/banks/promerica-cuenta-pdf')
const { readFixture } = require('../helpers/fixtures')

const LAYOUT = readFixture('promerica-cuenta-layout.txt')

describe('promerica-cuenta-pdf.detect', () => {
  test('exige banco, "Estado de Cuenta Al:" y la tabla de transacciones', () => {
    assert.equal(promerica.detect(LAYOUT), true)
    assert.equal(promerica.detect('BANCO PROMERICA'), false)
    assert.equal(promerica.detect(LAYOUT.replace(/BANCO PROMERICA/gi, 'OTRO BANCO')), false)
    assert.equal(promerica.detect(''), false)
  })
})

describe('promerica-cuenta-pdf.parse', () => {
  const out = promerica.parse(LAYOUT, 'estado-sintetico.pdf')

  test('cuenta, corte y moneda salen del documento, no se asumen', () => {
    assert.equal(out.accountNo, '12345678901')
    assert.equal(out.cardLast4, '8901')
    assert.equal(out.fechaCorte, '2026-09-30')
    assert.equal(out.bankId, 'promerica')
    assert.equal(out.cardType, 'corriente')
    assert.ok(out.transactions.every(t => t.moneda === 'DOP'))
    assert.deepEqual(out.warnings, [])
  })

  test('el signo sale de la variación del balance: créditos +, débitos −', () => {
    assert.deepEqual(out.transactions.map(t => t.monto), [2500, 10000, -800, -300])
  })

  test('la descripción en dos líneas se junta', () => {
    const t = out.transactions[1]
    assert.match(t.concepto, /ORIGINADA POR EL CLIEN\|000000000\|EMPRESA S$/)
    assert.equal(t.fecha_iso, '2026-09-10')
  })

  test('un mes posterior al corte pertenece al año anterior', () => {
    const dec = promerica.parse(LAYOUT.replace(/30 de Septiembre del 2026/, '15 de Enero del 2027').replace(/^02\/09/m, '02/12'), 'x.pdf')
    assert.equal(dec.transactions[0].fecha_iso, '2026-12-02')
  })

  test('balance final o totales que no cuadran → aviso de verificación', () => {
    const bad = promerica.parse(LAYOUT.replace(/(BALANCE FINAL\s+)16,400\.00/, '$199,999.00'), 'x.pdf')
    assert.ok(bad.warnings.some(w => w.code === 'VERIFICATION_MISMATCH' && /BALANCE FINAL/.test(w.detail)))
    const badTotals = promerica.parse(LAYOUT.replace(/(Total Otros Créditos \(1\)\s+)10,000\.00/, '$111,000.00'), 'x.pdf')
    assert.ok(badTotals.warnings.some(w => w.code === 'VERIFICATION_MISMATCH' && /créditos/.test(w.detail)))
  })

  test('si el balance no explica el movimiento, se usa la columna y la fila queda marcada', () => {
    const broken = promerica.parse(LAYOUT.replace('7,500.00', '7,777.00'), 'x.pdf')
    const t = broken.transactions[0]
    assert.equal(t.signo_indeterminado, true)
    assert.equal(t.monto, 2500, 'la columna Crédito decide')
    assert.ok(broken.warnings.some(w => w.code === 'SIGN_UNDETERMINED'))
  })
})

describe('promerica-cuenta-pdf — moneda', () => {
  const withTitle = (title) => LAYOUT.replace('CUENTA CORRIENTE CORPORATIVA PESOS RD$', title)

  test('US$ → USD, EUROS → EUR', () => {
    assert.equal(promerica.parse(withTitle('CUENTA DE AHORRO CORPORATIVA DOLARES US$'), 'x').transactions[0].moneda, 'USD')
    assert.equal(promerica.parse(withTitle('CUENTA DE AHORRO CORPORATIVA EUROS'), 'x').transactions[0].moneda, 'EUR')
  })

  test('EUROS y US$ a la vez → EUR con aviso para confirmar (no se adivina en silencio)', () => {
    const r = promerica.parse(withTitle('CUENTA DE AHORRO CORPORATIVA MAS FUTURO EUROS US$'), 'x')
    assert.equal(r.transactions[0].moneda, 'EUR')
    assert.ok(r.warnings.some(w => w.code === 'CURRENCY_ASSUMED'))
  })
})
