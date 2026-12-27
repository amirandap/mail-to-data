'use strict'
/**
 * parsers/banks/popular-csv.js
 *
 * Dos regresiones caras:
 *   1. El segundo paso hacía `.map((r, i) => …)` sobre el array FILTRADO pero
 *      indexaba `rawRows` SIN filtrar. Una sola fila con el monto ilegible
 *      desalineaba los dos lados por una posición: la comparación de balances
 *      dejaba de cuadrar, la fila caía al `sign = 1` por defecto y un DÉBITO se
 *      contabilizaba como INGRESO.
 *   2. `detect()` devolvía siempre una función, así que la guarda
 *      `popularCsv.detect(content) !== null` de pipeline.js era siempre cierta
 *      y cualquier CSV se aceptaba como export de Banco Popular.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const popularCsv = require('../../parsers/banks/popular-csv')
const { readFixture } = require('../helpers/fixtures')

const CSV_177 = readFixture('popular-ahorro-177.csv')

describe('popular-csv — dirección explícita en exports agrupados', () => {
  const header = [
    '# SINTÉTICO — ningún dato de cliente.',
    'Banco Popular Dominicano',
    'Cuenta: 00000177',
    'Fecha Posteo,Descripción Corta,Monto Transacción,Balance,No. Referencia,No. Serial,Descripción',
  ]

  test('un débito no se convierte en ingreso cuando el saldo de la fila anterior es menor', () => {
    const csv = [...header,
      '02/01/2026,Crédito,100.00,1000.00,,,ABONO SINTETICO',
      '01/01/2026,Débito Cuenta,250.00,1250.00,,,PAGO SINTETICO',
    ].join('\n')
    const rows = popularCsv.parseBancoPopular177(csv, 'agrupado.csv')
    assert.equal(rows[1].monto, -250)
    assert.equal(rows[1].tipo, 'gasto')
    assert.equal(rows[1].metodo_signo, 'keyword')
    assert.equal(rows.warnings.length, 0)
  })

  test('un crédito no se convierte en gasto cuando el saldo de la fila anterior es mayor', () => {
    const csv = [...header,
      '02/01/2026,Débito Cuenta,100.00,1000.00,,,PAGO SINTETICO',
      '01/01/2026,Crédito Transferencia,250.00,750.00,,,ABONO SINTETICO',
    ].join('\n')
    const rows = popularCsv.parseBancoPopular177(csv, 'agrupado.csv')
    assert.equal(rows[1].monto, 250)
    assert.equal(rows[1].tipo, 'ingreso')
    assert.equal(rows[1].metodo_signo, 'keyword')
  })

  test('conserva un nombre sintético que contiene uber sin convertirlo en un comercio', () => {
    const description = 'INTERNET: LAUBERTO SINTETICO RD$ .00'
    const csv = [...header,
      `01/01/2026,Crédito Transferencia,250.00,1250.00,,,${description}`,
    ].join('\n')
    const [row] = popularCsv.parseBancoPopular177(csv, 'nombre.csv')
    assert.equal(row.concepto, description)
    assert.equal(row.destino, description)
  })
})

describe('popular-csv — signo tras una fila con el monto ilegible', () => {
  const rows = popularCsv.parseBancoPopular177(CSV_177, 'popular-ahorro-177.csv')

  test('la fila ilegible se descarta y las demás se emiten', () => {
    assert.equal(rows.length, 3)
    assert.deepEqual(rows.map(r => r.fecha), ['01/01/2026', '03/01/2026', '04/01/2026'])
  })

  test('REGRESIÓN: la fila POSTERIOR a la ilegible conserva el signo correcto (era el débito contabilizado como ingreso)', () => {
    const posterior = rows.find(r => r.fecha === '03/01/2026')
    assert.equal(posterior.monto, -500, 'un pago a proveedor es un DÉBITO')
    assert.equal(posterior.tipo, 'gasto')
    assert.equal(
      posterior.metodo_signo, 'balance',
      'el signo debe salir del delta de balance contra la fila que FÍSICAMENTE precede, ' +
      'esté o no su monto legible; con el índice desalineado el delta no cuadraba, ' +
      'no había palabra clave y la fila quedaba como crédito',
    )
    assert.ok(!posterior.signo_indeterminado)
  })

  test('la cadena de deltas sigue intacta después: la fila siguiente también cuadra', () => {
    const ultima = rows.find(r => r.fecha === '04/01/2026')
    assert.equal(ultima.monto, -250)
    assert.equal(ultima.metodo_signo, 'balance')
  })

  test('la primera fila del archivo no tiene predecesor: se resuelve por palabra clave', () => {
    const primera = rows[0]
    assert.equal(primera.monto, 1000)
    assert.equal(primera.metodo_signo, 'keyword') // "DEPOSITO"
    assert.equal(primera.tipo, 'ingreso')
  })

  test('sin delta ni palabra clave NO se adivina: monto sin signo + signo_indeterminado', () => {
    const csv = [
      'Banco Popular Dominicano',
      'Cuenta: 00000177',
      'Fecha Posteo,Descripcion,Monto,Balance',
      '01/01/2026,MOVIMIENTO SIN PALABRA CLAVE,750.00,5000.00',
    ].join('\n')
    const [row] = popularCsv.parseBancoPopular177(csv, 'x.csv')
    assert.equal(row.monto, 750, 'la magnitud es de fiar')
    assert.equal(row.signo_indeterminado, true, 'la dirección NO lo es')
    assert.equal(row.tipo, null)
    assert.equal(row.metodo_signo, null)
  })

  test('el warning SIGN_UNDETERMINED viaja en `rows.warnings` sin ensuciar el array', () => {
    const csv = [
      'Banco Popular Dominicano',
      'Cuenta: 00000177',
      'Fecha Posteo,Descripcion,Monto,Balance',
      '01/01/2026,MOVIMIENTO SIN PALABRA CLAVE,750.00,5000.00',
    ].join('\n')
    const out = popularCsv.parseBancoPopular177(csv, 'x.csv')
    assert.equal(out.length, 1, '`warnings` no debe contarse como fila')
    assert.equal(out.warnings[0].code, 'SIGN_UNDETERMINED')
    assert.equal(JSON.parse(JSON.stringify(out)).length, 1)
  })

  test('el banco sale canonicalizado del bloque de cabecera', () => {
    assert.equal(rows[0].banco, 'popular', 'no "Banco Popular Dominicano"')
    assert.equal(rows[0].tarjeta_cuenta, '00000177')
  })
})

describe('popular-csv.detect', () => {
  test('REGRESIÓN: detect("col1,col2\\n1,2") === null (antes NUNCA devolvía falsy, así que cualquier CSV se parseaba como Banco Popular)', () => {
    assert.equal(popularCsv.detect('col1,col2\n1,2'), null)
  })

  test('un CSV que no es de ningún banco devuelve null', () => {
    assert.equal(popularCsv.detect(''), null)
    assert.equal(popularCsv.detect(null), null)
    assert.equal(popularCsv.detect('Nombre,Apellido\nJuan,Perez'), null)
  })

  test('reconoce la variante "177" por su cabecera', () => {
    assert.equal(popularCsv.detect(CSV_177), popularCsv.parseBancoPopular177)
  })

  test('reconoce la variante "movimientos" por su cabecera', () => {
    const csv = 'Titular,Numero de cuenta\nEMPRESA SINTETICA,000000000\n\nFecha,Descripcion,Debito,Credito,Balance\n'
    assert.equal(popularCsv.detect(csv), popularCsv.parseMovimientos)
  })
})

describe('popular-csv.parseMovimientos', () => {
  const csv = [
    'Titular,Numero de cuenta',
    'EMPRESA SINTETICA,000000000',
    '',
    'Fecha,Descripcion,Debito,Credito,Balance',
    '02/01/2026,DEPOSITO NOMINA,,"45,250.00","100,000.00"',
    '03/01/2026,PAGO PROVEEDOR ACME,"1,180.00",,"98,820.00"',
  ].join('\n')
  const rows = popularCsv.parseMovimientos(csv, 'movs.csv')

  test('el débito y el crédito vienen en columnas separadas: no hay nada que inferir', () => {
    assert.equal(rows.length, 2)
    assert.equal(rows[0].monto, 45250, 'REGRESIÓN: "45,250.00" no es 45.250')
    assert.equal(rows[1].monto, -1180)
    assert.ok(rows.every(r => r.signo_indeterminado === undefined))
  })

  test('este formato NO declara banco: `banco` queda en null, no en un valor inventado', () => {
    assert.equal(rows[0].banco, null, 'un fallback inventado etiquetaría mal el banco')
  })
})
