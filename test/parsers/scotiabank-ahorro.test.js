'use strict'
/**
 * parsers/banks/scotiabank-ahorro-pdf.js
 *
 * Las fechas de estas cuentas se imprimen SIN año ("28DIC"), y el período
 * cruza el fin de año ("26DIC25 a 25ENE26"). Estampar el año final del período
 * ponía diciembre del año anterior un año en el futuro; estampar
 * `new Date().getFullYear()` hacía que el resultado dependiera del reloj del
 * contenedor y que reprocesar un archivo histórico reescribiera todos los años.
 *
 * El parser recibe la salida de `pdftotext -layout`, así que el fixture ES ese
 * texto (`test/fixtures/scotiabank-ahorro-layout.txt`) — no hay PDF que
 * commitear ni poppler que invocar.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const scotia = require('../../parsers/banks/scotiabank-ahorro-pdf')
const { readFixture } = require('../helpers/fixtures')

const LAYOUT = readFixture('scotiabank-ahorro-layout.txt')

describe('scotiabank-ahorro-pdf.detect', () => {
  test('exige las dos marcas del documento', () => {
    assert.equal(scotia.detect(LAYOUT), true)
    assert.equal(scotia.detect('CUENTA DE AHORRO SCOTIAMAX'), false, 'falta la sección de transacciones')
    assert.equal(scotia.detect('Transacciones(retiros y depósitos)'), false, 'falta el producto')
    assert.equal(scotia.detect(''), false)
  })
})

describe('scotiabank-ahorro-pdf — el año se infiere del período, no del reloj', () => {
  const out = scotia.parse(LAYOUT, 'estado-sintetico.pdf')
  const tx = (fecha) => out.transactions.find(t => t.fecha === fecha)

  test('el período se lee entero', () => {
    assert.deepEqual(out.periodo, { from: '2025-12-26', to: '2026-01-25' })
    assert.equal(out.fechaCorte, '2026-01-25')
  })

  test('REGRESIÓN: con período "26DIC25 a 25ENE26", una transacción 28DIC se fecha en 2025, NO en 2026', () => {
    const t = tx('28/12/2025')
    assert.ok(t, `no se encontró la transacción del 28DIC: ${out.transactions.map(x => x.fecha).join(', ')}`)
    assert.equal(t.fecha_iso, '2025-12-28')
    assert.equal(t.fecha_us, '12/28/2025')
    assert.equal(t.monto, 12500)
    assert.ok(!out.transactions.some(x => x.fecha_iso === '2026-12-28'), 'un año 2026 sería el bug')
  })

  test('un mes anterior al de inicio del período toma el año FINAL', () => {
    const t = tx('03/01/2026')
    assert.ok(t)
    assert.equal(t.fecha_iso, '2026-01-03')
    assert.equal(t.monto, -1180, 'el sufijo "-" es un débito')
  })

  test('el resultado NO depende del reloj del proceso', () => {
    // Reparsear el mismo texto en cualquier momento debe dar exactamente lo mismo.
    const otra = scotia.parse(LAYOUT, 'estado-sintetico.pdf')
    assert.deepEqual(
      otra.transactions.map(t => t.fecha_iso),
      out.transactions.map(t => t.fecha_iso),
    )
    assert.ok(
      out.transactions.every(t => t.fecha_iso >= '2025-12-26' && t.fecha_iso <= '2026-01-25'),
      'todas las fechas caen dentro del período del que se infirieron',
    )
  })

  test('sin "Periodo de Estado" no se inventa un año: se avisa y no se emiten filas', () => {
    const sinPeriodo = LAYOUT.replace(/Periodo de Estado:.*\n/, '\n')
    const r = scotia.parse(sinPeriodo, 'x.pdf')
    assert.equal(r.transactions.length, 0)
    assert.ok(r.warnings.some(w => w.code === 'NO_CUTOFF_DATE'))
  })
})

describe('scotiabank-ahorro-pdf — descripciones y marca de agua', () => {
  const out = scotia.parse(LAYOUT, 'estado-sintetico.pdf')

  test('REGRESIÓN: una "A" final NO se recorta ("... S A" sobrevive)', () => {
    const t = out.transactions.find(x => x.concepto.startsWith('PAGO PROVEEDOR'))
    assert.ok(t, 'debe existir la transacción de tipo B (descripción en la línea anterior)')
    assert.equal(t.concepto, 'PAGO PROVEEDOR DDDDDD S A')
    assert.equal(t.monto, -2340.5)
  })

  test('los fragmentos de marca de agua sí se quitan de los bordes', () => {
    for (const t of out.transactions) {
      assert.ok(!/\b(?:OTI|SC|AX|AM)\b/.test(t.concepto), `fragmento de marca de agua en "${t.concepto}"`)
    }
  })

  test('el banco es el id canónico y la cuenta sale del documento', () => {
    assert.ok(out.transactions.every(t => t.banco === 'scotiabank'))
    assert.equal(out.accountNo, '123456789')
    assert.equal(out.bankId, 'scotiabank')
    assert.equal(out.cardType, 'ahorro')
  })

  test('el signo lo marca el sufijo +/- de cada monto', () => {
    assert.ok(out.transactions.filter(t => t.monto > 0).length >= 1)
    assert.ok(out.transactions.filter(t => t.monto < 0).length >= 2)
  })
})
