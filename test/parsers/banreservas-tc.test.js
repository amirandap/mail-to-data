'use strict'
/**
 * parsers/banks/banreservas-tc-pdf.js
 *
 * Fixture: `test/fixtures/banreservas-tc-layout.txt` — reproduce el doble
 * bloque RD$/US$ de una tarjeta VISA EMPRESARIAL sintética, con las 3
 * transacciones (2 en RD$: un pago y un cargo DGA; 1 en US$: un pago) que
 * cubren ambos bloques, con montos inventados (ver test/README.md).
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const bres = require('../../parsers/banks/banreservas-tc-pdf')
const { readFixture } = require('../helpers/fixtures')

const LAYOUT = readFixture('banreservas-tc-layout.txt')

describe('banreservas-tc-pdf.detect', () => {
  test('reconoce la estructura (banreservas.com + columnas + bloques de saldo), no el nombre del producto', () => {
    assert.equal(bres.detect(LAYOUT), true)
    assert.equal(bres.detect('Estado de Cuenta VISA EMPRESARIAL'), false, 'sólo el título no alcanza')
    assert.equal(bres.detect('banreservas.com'), false, 'falta la estructura del estado')
    assert.equal(bres.detect(''), false)
  })

  test('una tarjeta con un nombre de producto que nunca vimos se reconoce igual', () => {
    assert.equal(bres.detect(LAYOUT.replace('VISA EMPRESARIAL', 'AMERICAN EXPRESS PLATINUM')), true)
    assert.equal(bres.detect(LAYOUT.replace('Estado de Cuenta VISA EMPRESARIAL', 'Resumen')), true)
  })

  test('sin el dominio del banco no se reclama (otro emisor con la misma estructura)', () => {
    assert.equal(bres.detect(LAYOUT.replace(/banreservas\.com/g, 'otrobanco.com')), false)
  })

  test('ningún otro fixture de estados del repo lo dispara (sin falsos positivos)', () => {
    const fs = require('node:fs')
    const path = require('node:path')
    const dir = path.join(__dirname, '..', 'fixtures')
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('-layout.txt') && !n.startsWith('banreservas'))) {
      assert.equal(bres.detect(fs.readFileSync(path.join(dir, f), 'utf8')), false, f)
    }
  })
})

describe('banreservas-tc-pdf.parse', () => {
  const out = bres.parse(LAYOUT, 'estado-sintetico.pdf')
  const tx = (concepto, moneda) => out.transactions.find(t => t.concepto === concepto && t.moneda === moneda)

  test('tarjeta y fecha de corte se leen del documento', () => {
    assert.equal(out.cardLast4, '1234')
    assert.equal(out.accountNo, '1234')
    assert.equal(out.fechaCorte, '2026-08-30')
    assert.equal(out.bankId, 'banreservas')
  })

  test('3 transacciones: 2 en RD$ + 1 en US$, sin mezclar bloques de moneda', () => {
    assert.equal(out.transactions.length, 3)
    assert.equal(out.transactions.filter(t => t.moneda === 'DOP').length, 2)
    assert.equal(out.transactions.filter(t => t.moneda === 'USD').length, 1)
  })

  test('REGRESIÓN: un Crédito (columna derecha) entra en positivo — es un pago, no un gasto', () => {
    const t = tx('PAGO RECIBIDO VIA LBTR', 'DOP')
    assert.ok(t)
    assert.equal(t.monto, 22222)
    assert.equal(t.tipo, 'ingreso')
    assert.equal(t.fecha_iso, '2026-08-05')
  })

  test('un Débito (columna izquierda) entra en negativo — es un cargo/consumo', () => {
    const t = tx('DGA SANTO DOMINGO DO', 'DOP')
    assert.ok(t)
    assert.equal(t.monto, -33333)
    assert.equal(t.tipo, 'gasto')
  })

  test('el bloque US$ es independiente del bloque RD$ (mismo concepto, distinta moneda, no se confunden)', () => {
    const t = tx('PAGO RECIBIDO VIA LBTR', 'USD')
    assert.ok(t)
    assert.equal(t.monto, 5555)
    assert.equal(t.fecha_iso, '2026-08-14')
  })

  test('el año de las transacciones se infiere de "Fecha de Corte", no del reloj del proceso', () => {
    assert.ok(out.transactions.every(t => t.fecha_iso.startsWith('2026-08')))
  })
})

describe('banreservas-tc-pdf — MASTERCARD BLACK (mismo diseño que la VISA)', () => {
  const MC = readFixture('banreservas-mastercard-layout.txt')
  const out = bres.parse(MC, 'estado-mastercard-sintetico.pdf')

  test('detect acepta el layout Mastercard', () => {
    assert.equal(bres.detect(MC), true)
  })

  test('REGRESIÓN: los cargos de la tarjeta sin fecha de transacción entran (con la de proceso)', () => {
    const renov = out.transactions.find(t => t.concepto === 'PRORRATEO CARGO RENOVACION')
    assert.ok(renov, 'el cargo sin fecha de transacción se perdía')
    assert.equal(renov.monto, -9000)
    assert.equal(renov.fecha_iso, '2027-01-30')
    assert.equal(out.transactions.length, 6)
  })

  test('cada fila lleva SU tarjeta (titular y adicional), no la del encabezado', () => {
    const byConcept = c => out.transactions.find(t => t.concepto.startsWith(c)).tarjeta_cuenta
    assert.equal(byConcept('COMERCIO UNO'), '1234')
    assert.equal(byConcept('COMERCIO DOS'), '5678')
  })

  test('un consumo de diciembre en un corte de enero es del año anterior', () => {
    assert.equal(out.transactions.find(t => t.concepto.startsWith('COMERCIO UNO')).fecha_iso, '2026-12-28')
    assert.equal(out.transactions.find(t => t.concepto.startsWith('COMERCIO DOS')).fecha_iso, '2027-01-05')
  })

  test('se autovalida contra "Totales en": cuadra sin avisos', () => {
    assert.deepEqual(out.warnings, [])
  })

  test('si un monto se lee mal, VERIFICATION_MISMATCH', () => {
    const bad = bres.parse(MC.replace('9,000.00', '8,000.00'), 'x.pdf')
    assert.ok(bad.warnings.some(w => w.code === 'VERIFICATION_MISMATCH' && /DOP/.test(w.detail)))
  })
})
