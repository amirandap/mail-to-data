'use strict'
/**
 * test/helpers/tmpdb.js — bases SQLite desechables para las pruebas de migración.
 *
 * `db.js` resuelve su ruta y corre `migrate()` en el NIVEL SUPERIOR del módulo,
 * una sola vez por proceso. Para probar "una base con el esquema viejo se migra
 * al cargar el módulo" hace falta un proceso nuevo por escenario: de ahí
 * `loadDbIn()`, que ejecuta un fragmento de código en un `node` hijo con
 * `PARSING_DATA_DIR` apuntando al directorio que se le indique.
 */

const { execFileSync } = require('child_process')
const fs   = require('fs')
const os   = require('os')
const path = require('path')

const REPO_ROOT = path.join(__dirname, '..', '..')

/** Directorio temporal para una base de prueba. */
function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eps-db-'))
}

/**
 * Crea `<dir>/parsing.db` con el esquema HISTÓRICO anterior al incidente:
 * `purchase_orders_extractions` SIN `cliente_rnc`, `direccion_envio` ni
 * `direccion_facturacion`, y `PRAGMA user_version = 0` (una base creada por el
 * `db.exec()` único de `CREATE TABLE IF NOT EXISTS`, que no versionaba nada).
 *
 * Este es exactamente el estado que impedía arrancar el servicio: el
 * `db.prepare()` de `routes/purchase-orders.js` nombra esas tres columnas y
 * corre en el nivel superior del módulo.
 *
 * @returns {string} ruta del archivo creado
 */
function createLegacyDb(dir) {
  const Database = require(path.join(REPO_ROOT, 'node_modules', 'better-sqlite3'))
  const file = path.join(dir, 'parsing.db')
  const db = new Database(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bank_statements (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      source_file  TEXT NOT NULL,
      banco        TEXT,
      cuenta       TEXT,
      moneda       TEXT DEFAULT 'DOP',
      fecha_corte  TEXT,
      mes_estado   TEXT,
      file_type    TEXT CHECK(file_type IN ('csv', 'pdf', 'xls')),
      bank_id      TEXT,
      card_type    TEXT,
      card_last4   TEXT,
      billing_fecha_limite      TEXT,
      billing_pago_minimo_dop   REAL,
      billing_pago_minimo_usd   REAL,
      billing_balance_corte_dop REAL,
      billing_balance_corte_usd REAL,
      tx_count     INTEGER DEFAULT 0,
      parsed_at    TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bank_transactions (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      statement_id   INTEGER NOT NULL REFERENCES bank_statements(id) ON DELETE CASCADE,
      fecha          TEXT NOT NULL,
      fecha_us       TEXT,
      concepto       TEXT NOT NULL,
      monto          REAL NOT NULL,
      moneda         TEXT DEFAULT 'DOP',
      tarjeta_cuenta TEXT,
      destino        TEXT,
      total          REAL,
      banco          TEXT,
      tipo           TEXT CHECK(tipo IN ('gasto', 'ingreso', 'transferencia', 'nomina'))
    );
    CREATE TABLE IF NOT EXISTS invoices (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      source_file       TEXT NOT NULL,
      provider          TEXT,
      template          TEXT,
      fecha_vencimiento TEXT,
      monto_factura     REAL,
      balance           REAL,
      parsed_at         TEXT DEFAULT (datetime('now'))
    );
    -- El esquema VIEJO: sin cliente_rnc / direccion_envio / direccion_facturacion.
    CREATE TABLE IF NOT EXISTS purchase_orders_extractions (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      source_file       TEXT NOT NULL,
      cliente_email     TEXT,
      po_number         TEXT,
      cliente_nombre    TEXT,
      fecha_orden       TEXT,
      fecha_entrega     TEXT,
      monto_estimado    REAL,
      lineas_count      INTEGER DEFAULT 0,
      extraction_result TEXT,
      parsed_at         TEXT DEFAULT (datetime('now'))
    );
  `)
  db.pragma('user_version = 0')
  db.close()
  return file
}

/**
 * Ejecuta `code` en un proceso `node` hijo con `PARSING_DATA_DIR = dir`.
 *
 * El fragmento recibe `db` ya cargado (`require('<repo>/db')`) y debe terminar
 * llamando a `out(valor)`; el valor se serializa a JSON y se devuelve aquí.
 *
 * @param {string} dir  directorio de datos (o ':memory:')
 * @param {string} code cuerpo de función con acceso a `db` y `out`
 * @returns {*} el valor pasado a `out()`
 */
function loadDbIn(dir, code) {
  const script = `
    const db = require(${JSON.stringify(path.join(REPO_ROOT, 'db'))})
    const out = (v) => process.stdout.write('<<<RESULT>>>' + JSON.stringify(v))
    ;(() => { ${code} })()
  `
  const stdout = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, PARSING_DATA_DIR: dir },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const marker = stdout.indexOf('<<<RESULT>>>')
  if (marker === -1) throw new Error(`el proceso hijo no emitió resultado. stdout:\n${stdout}`)
  return JSON.parse(stdout.slice(marker + '<<<RESULT>>>'.length))
}

module.exports = { REPO_ROOT, tmpDataDir, createLegacyDb, loadDbIn }
