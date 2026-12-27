'use strict'
/**
 * Una sola petición no debe poder congelar ni tumbar el proceso.
 * El presupuesto es holgado a propósito: detecta saltos de órdenes de magnitud.
 */

process.env.PARSING_DATA_DIR = ':memory:'

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const popular = require('../../parsers/banks/popular-pdf')
const scotia = require('../../parsers/banks/scotiabank-pdf')
const scotiaCard = require('../../parsers/banks/scotiabank-tc-empresarial-pdf')
const ecf = require('../../parsers/ecf-xml')
const { htmlToText } = require('../../email-parsers/templates/_helpers')
const { findQrInImage } = require('../../parsers/utils/qr-scan')
const banreservasXls = require('../../parsers/banks/banreservas-xls')
const { tmpDir, rmDir, writeXlsx, banreservasSheetLegit } = require('../helpers/fixtures')

const BUDGET_MS = 500

function elapsedMs(fn) {
  const t0 = process.hrtime.bigint()
  fn()
  return Number(process.hrtime.bigint() - t0) / 1e6
}

const fast = (fn) => assert.ok(elapsedMs(fn) < BUDGET_MS, 'excede el presupuesto de tiempo')

describe('popular-pdf — entradas hostiles', () => {
  const header = '****-****-****-1234\n 1,000.00 500.00 01/07/2026 25/07/2026 100.00\n'

  test('una línea de movimiento con miles de espacios', () => {
    const line = `  01/07   01/07   REF   ${' '.repeat(2000)}x`
    fast(() => popular.parse(header + line, '', 'x.pdf'))
  })

  test('"VISA" seguido de miles de espacios', () => {
    fast(() => popular.parse(`${header}VISA${' '.repeat(3000)}x`, '', 'x.pdf'))
  })

  test('miles de líneas de movimiento casi válidas', () => {
    const line = `  01/07   01/07   REF${' '.repeat(470)}x`
    fast(() => popular.parse(header + `${line}\n`.repeat(4000), '', 'x.pdf'))
  })

  test('decenas de miles de líneas vacías', () => {
    fast(() => popular.parse(header + '\n'.repeat(40000), '', 'x.pdf'))
  })
})

describe('scotiabank-pdf — entradas hostiles', () => {
  test('decenas de miles de líneas vacías', () => {
    const text = 'Detalle Transacciones en Pesos' + '\n'.repeat(100000) + 'x'
    fast(() => scotia.parse(text, '', 'x.pdf'))
  })

  test('una línea de movimiento con miles de espacios', () => {
    const line = `      0000.  01/07/2026.  01/07/2026  x${' '.repeat(20000)}x`
    fast(() => scotia.parse(line, '', 'x.pdf'))
  })

  test('una fila partida (sin descripción) se sigue reconociendo', () => {
    const text = 'PAGO DE PRUEBA\n     0000.  11/03/2024.  11/03/2024              12,000.00.'
    assert.equal(scotia.parse(text, '', 'x.pdf').transactions[0].concepto, 'PAGO DE PRUEBA')
  })
})

describe('scotiabank-tc-empresarial-pdf — entradas hostiles', () => {
  test('una línea de movimiento con miles de espacios', () => {
    const line = `0000.  01/07/2026.  01/07/2026  x${' '.repeat(20000)}x`
    fast(() => scotiaCard.parse(`Detalle Transacciones en Pesos\n${line}`, 'x.pdf'))
  })
})

describe('ecf-xml — etiquetas sin cerrar', () => {
  const head = '<ECF><Encabezado><eNCF>E310000000001</eNCF><RNCEmisor>101000001</RNCEmisor>' +
    '<Totales><MontoTotal>1.00</MontoTotal></Totales></Encabezado>'

  for (const [name, body] of [
    ['<Item> sin cierre', `<DetallesItems>${'<Item>'.repeat(85000)}</DetallesItems>`],
    ['<Item sin ">"', `<DetallesItems>${'<Item '.repeat(85000)}</DetallesItems>`],
    ['<DetallesItems> sin cierre', '<DetallesItems>'.repeat(30000)],
    ['<NombreItem> sin cierre', `<DetallesItems><Item>${'<NombreItem>'.repeat(40000)}</Item></DetallesItems>`],
  ]) {
    test(name, () => fast(() => ecf.parse(`${head}${body}</ECF>`)))
  }
})

describe('htmlToText — "<" sin cerrar', () => {
  test('200.000 caracteres "<"', () => fast(() => htmlToText('<'.repeat(200000))))
})

describe('qr-scan — PNG con dimensiones enormes', () => {
  test('se rechaza por la cabecera, sin decodificar', () => {
    const png = Buffer.alloc(33)
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png)
    png.writeUInt32BE(30000, 16)
    png.writeUInt32BE(30000, 20)
    assert.throws(() => findQrInImage(png, 'image/png'), { code: 'IMAGE_TOO_LARGE' })
  })
})

describe('banreservas-xls — límites del libro', () => {
  function withBook(rows, check) {
    const dir = tmpDir('eps-xls-limit-')
    try { check(writeXlsx(dir, 'libro.xlsx', rows).filePath) } finally { rmDir(dir) }
  }

  test('un libro que se expande a más de 100 MB se rechaza antes de leerlo', () => {
    const big = 'a'.repeat(32000)
    withBook(Array.from({ length: 3500 }, (_, i) => [big + i]), (file) => {
      assert.throws(() => banreservasXls.parse(file, 'libro.xlsx'), { code: 'XLS_TOO_LARGE' })
    })
  })

  test('más filas que el tope se rechaza en vez de truncar', () => {
    const rows = [...banreservasSheetLegit(), ...Array.from({ length: 50001 }, () => ['x'])]
    withBook(rows, (file) => {
      assert.throws(() => banreservasXls.parse(file, 'libro.xlsx'), { code: 'XLS_TOO_LARGE' })
    })
  })
})
