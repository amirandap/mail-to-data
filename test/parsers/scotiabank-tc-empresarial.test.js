'use strict'
/**
 * parsers/banks/scotiabank-tc-empresarial-pdf.js
 *
 * Fixture: `test/fixtures/scotiabank-tc-empresarial-layout.txt` — dos
 * bloques de moneda (DOP con 2 cargos, USD con 1) con el punto suelto que
 * el banco imprime al final de cada campo, tal como aparece en el estado
 * real contra el que se validó (nunca commiteado, ver test/README.md).
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const scotiaTc = require('../../parsers/banks/scotiabank-tc-empresarial-pdf')
const { readFixture } = require('../helpers/fixtures')

const LAYOUT = readFixture('scotiabank-tc-empresarial-layout.txt')

describe('scotiabank-tc-empresarial-pdf.detect', () => {
  test('exige el bloque de detalle, VISA EMPRESARIAL y el dominio scotiabank', () => {
    assert.equal(scotiaTc.detect(LAYOUT), true)
    assert.equal(scotiaTc.detect('VISA EMPRESARIAL scotiabank.com'), false, 'falta "Detalle Transacciones en..."')
    assert.equal(scotiaTc.detect(''), false)
  })

  test('no se confunde con la cuenta de ahorro empresarial (mismo banco, otro producto)', () => {
    const ahorro = 'CUENTA ALTO RENDIMIENTO EMPRESARIAL USD\nTransacciones(retiros y depósitos)'
    assert.equal(scotiaTc.detect(ahorro), false)
  })
})

describe('scotiabank-tc-empresarial-pdf.parse', () => {
  const out = scotiaTc.parse(LAYOUT, 'estado-sintetico.pdf')
  const tx = (concepto) => out.transactions.find(t => t.concepto === concepto)

  test('tarjeta y fecha de corte se leen del documento', () => {
    assert.equal(out.cardLast4, '1234')
    assert.equal(out.fechaCorte, '2026-08-27')
    assert.equal(out.bankId, 'scotiabank')
  })

  test('3 transacciones: 2 en DOP + 1 en USD, sin mezclar bloques', () => {
    assert.equal(out.transactions.length, 3)
    assert.equal(out.transactions.filter(t => t.moneda === 'DOP').length, 2)
    assert.equal(out.transactions.filter(t => t.moneda === 'USD').length, 1)
  })

  test('todo cargo es un gasto (negativo) — no hay ejemplo real de un pago/crédito todavía', () => {
    const t = tx('CARGO COBERTURA DE SEGURO')
    assert.ok(t)
    assert.equal(t.monto, -550)
    assert.equal(t.tipo, 'gasto')
  })

  test('REGRESIÓN: el punto suelto al final de fecha/monto no se cuela en el dato', () => {
    const t = tx('COMERCIO SINTETICO, SANTO DOMINGO')
    assert.ok(t, `no se encontró; conceptos: ${out.transactions.map(x => x.concepto).join(' | ')}`)
    assert.equal(t.monto, -100)
    assert.equal(t.fecha_iso, '2026-08-19')
    assert.ok(!t.concepto.includes('.'), 'el punto suelto del layout no debe quedar en el concepto')
  })

  test('el bloque USD suma exacto contra "Balance al Corte" (25.00)', () => {
    const usdTotal = out.transactions.filter(t => t.moneda === 'USD').reduce((s, t) => s + t.monto, 0)
    assert.equal(Math.abs(usdTotal), 25)
  })
})
