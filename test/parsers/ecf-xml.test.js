'use strict'
/**
 * parsers/ecf-xml.js — e-CF (factura electrónica DGII).
 *
 * Tres regresiones:
 *   1. `parseFloat("1,180.00")` se para en la coma y devuelve 1: una factura de
 *      RD$1,180 se guardaba como RD$1, y la guarda `=== null` del llamador no
 *      podía verlo porque 1 no es null.
 *   2. Las entidades XML se dejaban sin decodificar, así que el proveedor
 *      quedaba como "FERRETER&#205;A ... &amp; HIJOS" y no casaba nunca con el
 *      mismo proveedor escrito de cualquier otra forma.
 *   3. `detect()` exigía el literal `<ECF>`, de modo que rechazaba TODO
 *      documento con namespace — es decir, todo documento válido de la DGII.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const ecf = require('../../parsers/ecf-xml')
const { readFixture } = require('../helpers/fixtures')

const XML = readFixture('ecf-invoice.xml')

describe('ecf-xml.detect', () => {
  test('REGRESIÓN: acepta `<ECF xmlns="...">` (el literal `<ECF>` rechazaba todo documento con namespace)', () => {
    assert.ok(XML.includes('<ECF xmlns='))
    assert.equal(ecf.detect(XML), true)
  })

  test('acepta también el root con prefijo de namespace', () => {
    assert.equal(
      ecf.detect('<ns2:ECF xmlns:ns2="x"><ns2:eNCF>E31</ns2:eNCF><ns2:RNCEmisor>101000001</ns2:RNCEmisor></ns2:ECF>'),
      true,
    )
  })

  test('y el root desnudo, sin atributos', () => {
    assert.equal(ecf.detect('<ECF><eNCF>E31</eNCF><RNCEmisor>101000001</RNCEmisor></ECF>'), true)
  })

  test('rechaza lo que no es un e-CF', () => {
    assert.equal(ecf.detect('<html><body>no</body></html>'), false)
    assert.equal(ecf.detect('<ECF><eNCF>E31</eNCF></ECF>'), false) // sin RNCEmisor
    assert.equal(ecf.detect(''), false)
    assert.equal(ecf.detect(null), false)
  })
})

describe('ecf-xml.parse', () => {
  const out = ecf.parse(XML)

  test('REGRESIÓN: <MontoTotal>1,180.00</MontoTotal> → monto_total === 1180 (parseFloat daba 1)', () => {
    assert.equal(out.monto_total, 1180)
    assert.equal(parseFloat('1,180.00'), 1, 'la implementación vieja, documentada')
  })

  test('subtotal e ITBIS también pasan por parseMonto', () => {
    assert.equal(out.monto_subtotal, 1000)
    assert.equal(out.monto_itbis, 180)
  })

  test('REGRESIÓN: las entidades XML se decodifican en el nombre del proveedor', () => {
    assert.equal(out.proveedor_nombre, 'FERRETERÍA GONZÁLEZ & HIJOS')
    assert.ok(!out.proveedor_nombre.includes('&amp;'))
    assert.ok(!out.proveedor_nombre.includes('&#'))
  })

  test('RNC, eNCF y fecha salen normalizados', () => {
    assert.equal(out.rnc, '101000001')
    assert.equal(out.ncf, 'E310000000001')
    assert.equal(out.fecha_factura, '2026-04-26', 'DD-MM-YYYY → ISO')
    assert.equal(out.moneda, 'DOP')
    assert.equal(out.fecha_vencimiento, null)
  })

  test('REGRESIÓN: una cantidad de 0 NO se reescribe como 1 (`??`, no `||`)', () => {
    assert.equal(out.lineas.length, 2)
    assert.equal(out.lineas[0].cantidad, 0, 'una línea anulada tiene cantidad 0, no 1')
    assert.equal(out.lineas[1].cantidad, 10)
    assert.equal(out.lineas[0].precio_unitario, 100)
  })

  test('subtotal + ITBIS cuadra con el total: sin warnings', () => {
    assert.deepEqual(out.warnings, [])
  })

  test('cuando NO cuadra se emite VERIFICATION_MISMATCH en vez de contabilizarlo en silencio', () => {
    const roto = XML.replace('<MontoTotal>1,180.00</MontoTotal>', '<MontoTotal>1,500.00</MontoTotal>')
    const r = ecf.parse(roto)
    assert.equal(r.monto_total, 1500)
    assert.equal(r.warnings.length, 1)
    assert.equal(r.warnings[0].code, 'VERIFICATION_MISMATCH')
  })

  test('sin RNC, sin eNCF o sin total NO se devuelve nada', () => {
    assert.equal(ecf.parse('<ECF><Encabezado></Encabezado></ECF>'), null)
    assert.equal(ecf.parse(XML.replace(/<RNCEmisor>.*?<\/RNCEmisor>/, '')), null)
    assert.equal(ecf.parse(XML.replace('<MontoTotal>1,180.00</MontoTotal>', '<MontoTotal>ilegible</MontoTotal>')), null,
      'un monto ilegible es null, no un número inventado')
  })
})
