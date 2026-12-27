'use strict'
/**
 * file-types.js — normalización de extensiones antes de tocar la base.
 *
 * El bug que motivó el módulo: `routes/pipeline.js` insertaba 'xlsx' crudo en
 * una columna con CHECK(file_type IN ('csv','pdf','xls')). El INSERT lanzaba,
 * un `catch` se lo tragaba con un console.warn, y la respuesta salía 200 OK con
 * `statementId: null` — indistinguible de un dry-run correcto.
 */

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const {
  UPLOAD_EXTENSIONS, STATEMENT_EXTENSIONS, STORED_FILE_TYPES,
  extensionOf, normalizeFileType, fileTypeCheckSql,
} = require('../../file-types')

describe('file-types.normalizeFileType', () => {
  test('REGRESIÓN: normalizeFileType("x.xlsx") === "xls" (antes se insertaba "xlsx" crudo y el CHECK de SQLite reventaba el INSERT en silencio)', () => {
    assert.equal(normalizeFileType('x.xlsx'), 'xls')
    assert.equal(normalizeFileType('xlsx'), 'xls')
    assert.equal(normalizeFileType('MovimientosDeCuenta.XLSX'), 'xls')
    assert.ok(!STORED_FILE_TYPES.includes('xlsx'), '"xlsx" NO es un valor almacenable')
  })

  test('acepta tanto un nombre de archivo como una extensión suelta', () => {
    assert.equal(normalizeFileType('estado.csv'), 'csv')
    assert.equal(normalizeFileType('csv'), 'csv')
    assert.equal(normalizeFileType('estado.PDF'), 'pdf')
    assert.equal(normalizeFileType('estado.xls'), 'xls')
  })

  test('devuelve null en vez de adivinar cuando no hay equivalencia', () => {
    assert.equal(normalizeFileType('contrato.docx'), null)
    assert.equal(normalizeFileType('factura.xml'), null)
    assert.equal(normalizeFileType('foto.png'), null)
    assert.equal(normalizeFileType('sin-extension'), null)
    assert.equal(normalizeFileType(''), null)
    assert.equal(normalizeFileType(null), null)
  })

  test('un nombre con varios puntos usa la ÚLTIMA extensión', () => {
    assert.equal(normalizeFileType('estado.2026.01.xlsx'), 'xls')
  })
})

describe('file-types.extensionOf', () => {
  test('devuelve la extensión en minúsculas, sin punto', () => {
    assert.equal(extensionOf('Estado.PDF'), 'pdf')
    assert.equal(extensionOf('a.b.c.XlSx'), 'xlsx')
  })

  test('sin extensión devuelve cadena vacía', () => {
    assert.equal(extensionOf('archivo'), '')
    assert.equal(extensionOf(''), '')
    assert.equal(extensionOf(null), '')
  })

  test('un punto dentro de un directorio no cuenta como extensión', () => {
    assert.equal(extensionOf('carpeta.vieja/archivo'), '')
  })
})

describe('file-types.fileTypeCheckSql', () => {
  test('la cláusula CHECK se DERIVA de STORED_FILE_TYPES, nunca se escribe a mano', () => {
    const sql = fileTypeCheckSql('file_type')
    for (const t of STORED_FILE_TYPES) {
      assert.ok(sql.includes(`'${t}'`), `el CHECK debe incluir '${t}'`)
    }
    assert.ok(!sql.includes("'xlsx'"))
    assert.ok(sql.startsWith('CHECK(file_type IN ('))
  })

  test('acepta otro nombre de columna', () => {
    assert.ok(fileTypeCheckSql('tipo_archivo').startsWith('CHECK(tipo_archivo IN ('))
  })
})

describe('file-types — listas de extensiones', () => {
  test('todo tipo almacenable es una extensión de estado de cuenta aceptada', () => {
    for (const t of STORED_FILE_TYPES) {
      assert.ok(STATEMENT_EXTENSIONS.includes(t), `${t} debe ser subible a /pipeline`)
    }
  })

  test('toda extensión de estado de cuenta normaliza a un tipo almacenable', () => {
    for (const ext of STATEMENT_EXTENSIONS) {
      assert.ok(
        STORED_FILE_TYPES.includes(normalizeFileType(ext)),
        `${ext} debe tener equivalencia almacenable (es lo que rompía con xlsx)`,
      )
    }
  })

  test('las extensiones de estado de cuenta son un subconjunto de las subibles', () => {
    for (const ext of STATEMENT_EXTENSIONS) {
      assert.ok(UPLOAD_EXTENSIONS.includes(ext))
    }
  })
})
