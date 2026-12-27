'use strict'
/**
 * db.js — migraciones.
 *
 * EL INCIDENTE que este archivo blinda: el esquema vivía en un único
 * `db.exec()` de `CREATE TABLE IF NOT EXISTS`, sin `PRAGMA user_version` ni un
 * solo `ALTER TABLE`. Cuando se añadieron `cliente_rnc`, `direccion_envio` y
 * `direccion_facturacion` a `purchase_orders_extractions`, sobre una base que
 * YA existía el `CREATE TABLE IF NOT EXISTS` es un no-op: las columnas nunca
 * aparecían, el `db.prepare()` de `routes/purchase-orders.js` que las nombra
 * lanzaba, y como ese prepare corre en el nivel superior del módulo, EL SERVICIO
 * ENTERO NO ARRANCABA.
 *
 * `db.js` corre `migrate()` en el nivel superior, una vez por proceso, así que
 * cada escenario necesita un `node` hijo propio: eso es `loadDbIn()`.
 */

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')

const { tmpDataDir, createLegacyDb, loadDbIn } = require('../helpers/tmpdb')

const COLUMNAS_DEL_INCIDENTE = ['cliente_rnc', 'direccion_envio', 'direccion_facturacion']

describe('db — una base con el esquema VIEJO se migra al cargar el módulo', () => {
  let dir

  before(() => {
    dir = tmpDataDir()
    createLegacyDb(dir)
  })

  after(() => fs.rmSync(dir, { recursive: true, force: true }))

  test('el punto de partida es realmente el esquema viejo (user_version 0, sin las tres columnas)', () => {
    const Database = require('better-sqlite3')
    const db = new Database(`${dir}/parsing.db`)
    const cols = db.prepare('PRAGMA table_info(purchase_orders_extractions)').all().map(c => c.name)
    assert.equal(db.pragma('user_version', { simple: true }), 0)
    for (const c of COLUMNAS_DEL_INCIDENTE) {
      assert.ok(!cols.includes(c), `la base de partida NO debe tener ${c}`)
    }
    db.close()
  })

  test('REGRESIÓN: cargar db.js sobre esa base la migra y añade las tres columnas del incidente', () => {
    const out = loadDbIn(dir, `
      out({
        version: db.pragma('user_version', { simple: true }),
        schemaVersion: db.SCHEMA_VERSION,
        columnas: db.columnNames('purchase_orders_extractions'),
      })
    `)

    assert.equal(out.version, out.schemaVersion, 'la base queda en la versión que el código espera')
    assert.ok(out.version >= 2)
    for (const c of COLUMNAS_DEL_INCIDENTE) {
      assert.ok(out.columnas.includes(c), `falta ${c} tras migrar`)
    }
  })

  test('REGRESIÓN: un INSERT que NOMBRA las tres columnas funciona (es el prepare que tumbaba el arranque)', () => {
    const out = loadDbIn(dir, `
      const stmt = db.prepare(\`
        INSERT INTO purchase_orders_extractions
          (source_file, cliente_email, po_number, cliente_nombre, cliente_rnc,
           direccion_envio, direccion_facturacion, fecha_orden, monto_estimado, lineas_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      \`)
      const info = stmt.run('orden-sintetica.pdf', 'compras@ejemplo.test', 'PO-0001',
        'CLIENTE SINTETICO SRL', '101000001', 'Calle Falsa 123', 'Calle Falsa 123', '2026-04-26', 1180, 2)
      const row = db.prepare('SELECT cliente_rnc, direccion_envio, direccion_facturacion FROM purchase_orders_extractions WHERE id = ?')
        .get(info.lastInsertRowid)
      out({ ok: true, row })
    `)

    assert.equal(out.ok, true)
    assert.equal(out.row.cliente_rnc, '101000001')
    assert.equal(out.row.direccion_envio, 'Calle Falsa 123')
    assert.equal(out.row.direccion_facturacion, 'Calle Falsa 123')
  })

  test('los datos que ya estaban en la base sobreviven a la migración', () => {
    const primero = loadDbIn(dir, `
      db.prepare('INSERT INTO invoices (source_file, provider, monto_factura) VALUES (?, ?, ?)')
        .run('factura-sintetica.pdf', 'proveedor-test', 1180)
      out({ n: db.prepare('SELECT COUNT(*) c FROM invoices').get().c })
    `)
    const segundo = loadDbIn(dir, `out({ n: db.prepare('SELECT COUNT(*) c FROM invoices').get().c })`)
    assert.equal(segundo.n, primero.n, 'una migración no borra datos del usuario')
  })

  test('re-ejecutar la migración es IDEMPOTENTE: ni duplica columnas ni lanza', () => {
    const out = loadDbIn(dir, `
      const antes = db.columnNames('purchase_orders_extractions')
      const v1 = db.migrate()          // segunda vez en este proceso
      const v2 = db.migrate()          // tercera
      out({
        antes, despues: db.columnNames('purchase_orders_extractions'),
        v1, v2, version: db.pragma('user_version', { simple: true }),
      })
    `)
    assert.deepEqual(out.despues, out.antes, 'ninguna columna nueva ni repetida')
    assert.equal(out.v1, out.v2)
    assert.equal(out.version, out.v2)
    assert.equal(new Set(out.despues).size, out.despues.length, 'sin nombres duplicados')
  })

  test('volver a cargar el módulo sobre la base ya migrada no cambia nada', () => {
    const a = loadDbIn(dir, `out({ v: db.pragma('user_version', { simple: true }), c: db.columnNames('purchase_orders_extractions') })`)
    const b = loadDbIn(dir, `out({ v: db.pragma('user_version', { simple: true }), c: db.columnNames('purchase_orders_extractions') })`)
    assert.deepEqual(a, b)
  })
})

describe('db — una base NUEVA recorre exactamente el mismo camino', () => {
  let dir
  before(() => { dir = tmpDataDir() })
  after(() => fs.rmSync(dir, { recursive: true, force: true }))

  test('una base vacía llega a la última versión con todas las tablas y columnas', () => {
    const out = loadDbIn(dir, `
      out({
        version: db.pragma('user_version', { simple: true }),
        schemaVersion: db.SCHEMA_VERSION,
        tablas: ['bank_statements', 'bank_transactions', 'invoices', 'purchase_orders_extractions']
          .filter(t => db.tableExists(t)),
        po: db.columnNames('purchase_orders_extractions'),
      })
    `)
    assert.equal(out.version, out.schemaVersion)
    assert.equal(out.tablas.length, 4)
    for (const c of COLUMNAS_DEL_INCIDENTE) assert.ok(out.po.includes(c))
  })

  test('el ALTER TABLE se ejercita SIEMPRE, también en una base nueva (por eso la migración 1 es el esquema histórico)', () => {
    const out = loadDbIn(':memory:', `
      const m2 = db.MIGRATIONS.find(m => m.version === 2)
      const base = db.MIGRATIONS.find(m => m.version === 1)
      out({
        m2Existe: Boolean(m2),
        // La migración 1 NO debe declarar las columnas del incidente: las añade la 2.
        baseDeclara: ${JSON.stringify(COLUMNAS_DEL_INCIDENTE)}
          .filter(c => String(base.up).includes(c)),
      })
    `)
    assert.equal(out.m2Existe, true)
    assert.deepEqual(out.baseDeclara, [], 'la migración 1 es el esquema HISTÓRICO, sin las tres columnas')
  })

  test('los CHECK grabados coinciden con file-types.js y schemas.js', () => {
    const out = loadDbIn(dir, `out({ problemas: db.assertConstraintsMatchSources() })`)
    assert.deepEqual(out.problemas, [], 'un CHECK divergente exige una migración que reconstruya la tabla')
  })

  test('PARSING_DATA_DIR=:memory: da una base efímera (ninguna prueba escribe en el repo)', () => {
    const out = loadDbIn(':memory:', `out({ inMemory: db.IN_MEMORY, file: db.DB_FILE, dataDir: db.DATA_DIR })`)
    assert.equal(out.inMemory, true)
    assert.equal(out.file, ':memory:')
    assert.equal(out.dataDir, null)
  })
})

describe('db — utilidades de esquema', () => {
  test('addColumnIfMissing es idempotente y sólo devuelve true la primera vez', () => {
    const out = loadDbIn(':memory:', `
      const a = db.addColumnIfMissing('invoices', 'columna_de_prueba', 'TEXT')
      const b = db.addColumnIfMissing('invoices', 'columna_de_prueba', 'TEXT')
      out({ a, b, tiene: db.columnNames('invoices').includes('columna_de_prueba') })
    `)
    assert.equal(out.a, true)
    assert.equal(out.b, false)
    assert.equal(out.tiene, true)
  })

  test('addColumnIfMissing sobre una tabla inexistente no lanza', () => {
    const out = loadDbIn(':memory:', `out({ r: db.addColumnIfMissing('tabla_que_no_existe', 'x', 'TEXT') })`)
    assert.equal(out.r, false)
  })

  test('createIndexIfColumnsExist prefiere un índice ausente a un arranque fallido', () => {
    const out = loadDbIn(':memory:', `
      out({
        conColumnaAusente: db.createIndexIfColumnsExist('idx_prueba', 'invoices', ['columna_inexistente']),
        conTablaAusente:   db.createIndexIfColumnsExist('idx_prueba2', 'tabla_inexistente', ['x']),
        ok:                db.createIndexIfColumnsExist('idx_prueba3', 'invoices', ['source_file']),
      })
    `)
    assert.equal(out.conColumnaAusente, false)
    assert.equal(out.conTablaAusente, false)
    assert.equal(out.ok, true)
  })
})
