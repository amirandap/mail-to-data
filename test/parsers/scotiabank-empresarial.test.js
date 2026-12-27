'use strict'
/**
 * parsers/banks/scotiabank-empresarial-pdf.js
 *
 * Fixture: `test/fixtures/scotiabank-empresarial-layout.txt` — reproduce las
 * 4 formas de fila que el parser tiene que distinguir: Type A con
 * continuación (05JUL), Type B con preámbulo + continuación (10JUL, 15JUL),
 * Type A simple sin continuación (31JUL), más dos REGRESIONES encontradas al
 * conciliar un estado real contra su propio resumen impreso ("Número de
 * Depósitos"/"Número de Retiros"): un monto grande envuelto en su propia
 * línea de layout (20JUL) y una descripción con "DEBITO" sin tilde que el
 * filtro del encabezado de columna se comía entera (21JUL) — juntas hacían
 * perder 8 de 35 transacciones en un mes real, en silencio (sin warning).
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const scotiaEmp = require('../../parsers/banks/scotiabank-empresarial-pdf')
const { readFixture } = require('../helpers/fixtures')

const LAYOUT = readFixture('scotiabank-empresarial-layout.txt')

describe('scotiabank-empresarial-pdf.detect', () => {
  test('exige el producto EMPRESARIAL, no el Scotiamax personal', () => {
    assert.equal(scotiaEmp.detect(LAYOUT), true)
    assert.equal(scotiaEmp.detect('CUENTA DE AHORRO SCOTIAMAX\nTransacciones(retiros y depósitos)'), false, 'Scotiamax no es este producto')
    assert.equal(scotiaEmp.detect('CUENTA ALTO RENDIMIENTO EMPRESARIAL'), false, 'falta la sección de transacciones')
    assert.equal(scotiaEmp.detect(''), false)
  })

  test('también reconoce el producto EUR ("AHORRO PEQUEÑA EMPRESA")', () => {
    const eur = 'CUENTA DE AHORRO PEQUEÑA EMPRESA EUR\nTransacciones(retiros y depósitos) - 1'
    assert.equal(scotiaEmp.detect(eur), true)
  })
})

describe('scotiabank-empresarial-pdf.parse', () => {
  const out = scotiaEmp.parse(LAYOUT, 'estado-sintetico.pdf')
  const tx = (concepto) => out.transactions.find(t => t.concepto === concepto)

  test('cuenta, moneda y período se leen del documento', () => {
    assert.equal(out.accountNo, '123456789')
    assert.equal(out.bankId, 'scotiabank')
    assert.deepEqual(out.periodo, { from: '2026-06-30', to: '2026-07-31' })
    assert.equal(out.fechaCorte, '2026-07-31')
    assert.ok(out.transactions.every(t => t.moneda === 'USD'), 'el producto del fixture es USD')
  })

  test('6 transacciones: ni la watermark ni el Balance Inicial/Final cuelan filas de más', () => {
    assert.equal(out.transactions.length, 6)
  })

  test('Type A con continuación después (05JUL): descripción propia + línea siguiente, sin comerse el preámbulo del próximo Type B', () => {
    const t = tx('CR TRANSF. DE EMPRESA REMITENTE SINTETICA, S.R.L.')
    assert.ok(t, `no se encontró; conceptos: ${out.transactions.map(x => x.concepto).join(' | ')}`)
    assert.equal(t.monto, 8500)
    assert.equal(t.fecha_iso, '2026-07-05')
  })

  test('Type B con preámbulo + continuación (10JUL): el monto entra en negativo (DÉBITO)', () => {
    const t = tx('Deb Transf. Cta/Pago TRF A: 5555')
    assert.ok(t)
    assert.equal(t.monto, -1180)
    assert.equal(t.fecha_iso, '2026-07-10')
  })

  test('REGRESIÓN: dos Type B seguidos (10JUL, 15JUL) no funden sus continuaciones — cada uno se queda con la suya', () => {
    const t = tx('PAGO PROVEEDOR SINTETICO Posteo Trans Transf 12345 67890123')
    assert.ok(t, `no se encontró; conceptos: ${out.transactions.map(x => x.concepto).join(' | ')}`)
    assert.equal(t.monto, -25)
    assert.equal(t.fecha_iso, '2026-07-15')
  })

  test('Type A simple sin continuación (31JUL, fin de tabla)', () => {
    const t = tx('CR PAGO INTERESES GENERADOS')
    assert.ok(t)
    assert.equal(t.monto, 5)
    assert.equal(t.fecha_iso, '2026-07-31')
  })

  test('el watermark vertical (fragmentos XX/YY/ZZ/... al inicio de línea + dígito suelto al final) no se cuela en ningún concepto', () => {
    for (const t of out.transactions) {
      assert.ok(!/\b(?:XX|YY|ZZ|AA|BB|CC|DD|EE|FF|GG|HH|II)\b/.test(t.concepto), `fragmento de marca de agua en "${t.concepto}"`)
    }
  })

  test('el signo lo marca el sufijo +/- de cada monto, la columna Balance (sin signo) nunca se confunde con un monto', () => {
    assert.equal(out.transactions.filter(t => t.monto > 0).length, 2)
    assert.equal(out.transactions.filter(t => t.monto < 0).length, 4)
  })

  test('REGRESIÓN: un monto grande envuelto en su propia línea ("$ -" en el ancla, dígitos en la línea de abajo) no se pierde', () => {
    const t = tx('PAGO PRESTAMO GRANDE PAGO CAPITAL')
    assert.ok(t, `no se encontró; conceptos: ${out.transactions.map(x => x.concepto).join(' | ')}`)
    assert.equal(t.monto, -1000000)
    assert.equal(t.fecha_iso, '2026-07-20')
  })

  test('REGRESIÓN: "DEBITO" sin tilde en la descripción no se confunde con el encabezado "DÉBITO" y se descarta', () => {
    const t = tx('DEBITO SCOTIADIRECT 2, EMPRESA SINTETICA SRL')
    assert.ok(t, `no se encontró; conceptos: ${out.transactions.map(x => x.concepto).join(' | ')}`)
    assert.equal(t.monto, -50)
    assert.equal(t.fecha_iso, '2026-07-21')
  })
})
