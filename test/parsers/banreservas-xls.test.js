'use strict'
/**
 * Motor `banreservas-xls` de pipeline.js — verificación por CONTENIDO.
 *
 * Antes, tanto este motor como `detect.js:detectAndParseXls` aceptaban
 * CUALQUIER hoja de cálculo y `banreservas-xls.js` estampaba
 * `banco: 'Banreservas'` hardcodeado. Un XLSX de otro banco con las columnas en
 * las mismas posiciones se importaba entero, mal etiquetado y en silencio.
 *
 * Los dos libros se generan con `XLSX.utils.aoa_to_sheet` en un directorio
 * temporal: NO se commitea ningún binario.
 */

// db.js se importa a través de pipeline.js → routes; base efímera por proceso.
process.env.PARSING_DATA_DIR = ':memory:'

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')

const { runPipeline } = require('../../pipeline')
const banreservasXls = require('../../parsers/banks/banreservas-xls')
const {
  tmpDir, rmDir, writeXlsx, banreservasSheetLegit, banreservasSheetImpostor,
} = require('../helpers/fixtures')

let dir, legit, impostor

before(() => {
  dir      = tmpDir('eps-xls-')
  legit    = writeXlsx(dir, 'MovimientosDeCuenta.xlsx',          banreservasSheetLegit())
  impostor = writeXlsx(dir, 'MovimientosDeCuenta-impostor.xlsx', banreservasSheetImpostor())
})

after(() => rmDir(dir))

describe('banreservas-xls — un libro SIN las marcas del banco se rechaza', () => {
  test('REGRESIÓN: mismas columnas, mismas posiciones, sin marcadores → error con code === "XLS_NOT_BANRESERVAS"', () => {
    assert.throws(
      () => runPipeline({ buffer: impostor.buffer, fileName: 'MovimientosDeCuenta-impostor.xlsx' }),
      (err) => {
        assert.equal(err.code, 'XLS_NOT_BANRESERVAS')
        assert.equal(err.status, 422, 'es un error del CLIENTE, no un 500')
        assert.equal(err.expose, true, 'el mensaje explica qué marcador falta')
        assert.match(err.message, /Banreservas/)
        return true
      },
    )
  })

  test('el impostor tiene EXACTAMENTE las mismas posiciones de columna que el legítimo', () => {
    const a = banreservasSheetLegit()
    const b = banreservasSheetImpostor()
    assert.equal(a.length, b.length)
    assert.equal(a[5][6], b[5][6], 'columna de crédito')
    assert.equal(a[6][4], b[6][4], 'columna de débito')
    assert.notEqual(a[1][1], b[1][1], 'lo único que cambia es la etiqueta "Número de cuenta"')
    assert.notEqual(a[4][1], b[4][1], '…y la cabecera "Fecha"')
  })

  test('detect() por contenido: falta la etiqueta de cuenta O la cabecera "Fecha"', () => {
    assert.equal(banreservasXls.detect(legit.filePath), true)
    assert.equal(banreservasXls.detect(impostor.filePath), false)

    const sinFecha = writeXlsx(dir, 'sin-fecha.xlsx', [
      ['', 'Número de cuenta', '', '', '', '', '', '', ''],
      ['', '000000000', '', '', '', '', '', '', ''],
      ['', 'Fecha Valor', 'Descripción', '', 'Débito', '', 'Crédito', '', 'Balance'],
    ])
    assert.equal(banreservasXls.detect(sinFecha.filePath), false, 'la cabecera debe ser exactamente "Fecha"')
  })
})

describe('banreservas-xls — un Banreservas legítimo sigue parseando', () => {
  test('REGRESIÓN: el archivo con las dos marcas se parsea entero', () => {
    const out = runPipeline({ buffer: legit.buffer, fileName: 'MovimientosDeCuenta.xlsx' })
    assert.equal(out.template.id, 'banreservas-ahorro')
    assert.equal(out.rows.length, 2)
    assert.equal(out.meta.banco, 'banreservas')
    assert.equal(out.meta.cuenta, '000000000')
  })

  test('los montos pasan por money.js y el crédito/débito viene de columnas separadas', () => {
    const { rows } = runPipeline({ buffer: legit.buffer, fileName: 'MovimientosDeCuenta.xlsx' })
    assert.equal(rows[0].monto, 45250, '"45,250.00" no es 45.250')
    assert.equal(rows[0].tipo, 'ingreso')
    assert.equal(rows[1].monto, -1180, 'el débito sale negativo')
    assert.equal(rows[1].tipo, 'gasto')
    assert.equal(rows[0].total, 100000)
  })

  test('el banco es el id canónico de banks.js, no un literal', () => {
    const { rows } = runPipeline({ buffer: legit.buffer, fileName: 'MovimientosDeCuenta.xlsx' })
    assert.ok(rows.every(r => r.banco === 'banreservas'), 'nunca "Banreservas" con mayúscula')
  })

  test('las fechas se normalizan a DD/MM/YYYY + MM/DD/YYYY', () => {
    const { rows } = runPipeline({ buffer: legit.buffer, fileName: 'MovimientosDeCuenta.xlsx' })
    assert.equal(rows[0].fecha, '02/01/2026')
    assert.equal(rows[0].fecha_us, '01/02/2026')
  })
})
