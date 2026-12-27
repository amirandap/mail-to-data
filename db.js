'use strict'
/**
 * db.js — SQLite propia del microservicio de parsing.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * QUÉ SE PERSISTE Y POR QUÉ  (leer antes de añadir una columna)
 * ─────────────────────────────────────────────────────────────────────────────
 * Esta base NO es la contabilidad. Es una copia de auditoría del servicio: sirve
 * para (a) depurar por qué un archivo se parseó como se parseó, y (b) detectar
 * que un mismo estado ya se procesó (dedup). El sistema contable del llamador
 * es el dueño real del dato.
 *
 *   bank_statements             — un registro por archivo parseado. Contiene
 *                                 IDENTIFICADORES DE CUENTA (`cuenta`,
 *                                 `card_last4`) y BALANCES (`billing_*`).
 *   bank_transactions           — una fila por transacción: fecha, concepto
 *                                 (nombre del comercio), monto, destino.
 *   invoices                    — factura/recibo de proveedor: monto y balance.
 *   purchase_orders_extractions — DATOS PERSONALES DEL CLIENTE: email, nombre,
 *                                 RNC, dirección de envío y de facturación,
 *                                 MÁS `extraction_result` con el JSON completo
 *                                 de la extracción, que duplica todo lo anterior.
 *
 * Consecuencias de eso, explícitas:
 *
 *   1. RETENCIÓN. No hay política automática de expiración, a propósito: borrar
 *      datos financieros es una decisión del dueño del servicio, no del código.
 *      Lo que sí existe es la herramienta: `purgeOlderThan(days)` y
 *      `purgeExtractionResults(days)`. NINGUNA se ejecuta sola. Engancharlas a
 *      un cron es una decisión de operación pendiente.
 *
 *   2. `extraction_result` DUPLICA columnas ya normalizadas (po_number,
 *      cliente_nombre, cliente_rnc, direcciones, fechas, monto). Se conserva
 *      solo para poder auditar una extracción reciente que salió mal.
 *      PROPUESTA (pendiente de aprobación): truncarlo a los N días con
 *      `purgeExtractionResults(N)` — las columnas normalizadas sobreviven y la
 *      superficie de datos personales se reduce sin perder el registro.
 *
 *   3. NO HAY CIFRADO EN REPOSO. Deliberado: SQLCipher/better-sqlite3-multiple-
 *      ciphers es una dependencia nueva más una gestión de llaves, y ambas son
 *      decisión de operación. Mientras tanto la protección real es el permiso
 *      del volumen donde vive el archivo (`PARSING_DATA_DIR`). ANOTADO, no
 *      resuelto.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ESQUEMA VERSIONADO  (por qué existe MIGRATIONS)
 * ─────────────────────────────────────────────────────────────────────────────
 * El esquema vivía en un único `db.exec()` de `CREATE TABLE IF NOT EXISTS`, sin
 * `PRAGMA user_version` ni un solo `ALTER TABLE`. Eso ya rompió el servicio una
 * vez: cuando se añadieron `cliente_rnc`, `direccion_envio` y
 * `direccion_facturacion` a `purchase_orders_extractions`, sobre una base que YA
 * existía el `CREATE TABLE IF NOT EXISTS` es un no-op, así que las columnas
 * nunca aparecían; el `db.prepare()` de `routes/purchase-orders.js` que las
 * nombra lanzaba, y como ese prepare corre en el nivel superior del módulo, el
 * proceso entero no arrancaba. Sobrevivía solo porque la imagen no declaraba
 * `VOLUME` y la base se recreaba vacía en cada redeploy.
 *
 * Regla desde ahora: **el esquema solo cambia añadiendo una entrada a
 * MIGRATIONS**. Nunca editando la migración 1. Una migración es idempotente
 * (comprueba `PRAGMA table_info` antes de tocar nada) y corre en su propia
 * transacción junto con el bump de `user_version`.
 *
 * La migración 1 es el esquema base HISTÓRICO (sin las tres columnas del
 * incidente) y la 2 las añade con `ALTER TABLE`. Es a propósito: así una base
 * nueva recorre exactamente el mismo camino que una base vieja y el `ALTER` se
 * ejercita siempre, en vez de ser código que solo corre en producción el día
 * malo.
 *
 * LÍMITE CONOCIDO: SQLite no sabe alterar una cláusula `CHECK`. Los CHECK de
 * `file_type` y `tipo` se derivan de `file-types.js` y `schemas.js`, pero solo
 * en el momento de CREAR la tabla. Si esas listas crecen, una base ya existente
 * conserva el CHECK viejo — hace falta una migración que reconstruya la tabla
 * (create-copy-drop-rename). `assertConstraintsMatchSources()` avisa por consola
 * cuando detecta esa divergencia en vez de dejarla silenciosa.
 */

const path     = require('path')
const fs       = require('fs')
const Database = require('better-sqlite3')

const { fileTypeCheckSql, normalizeFileType, STORED_FILE_TYPES } = require('./file-types')
const { bankId }        = require('./banks')
const { round2 }        = require('./money')
const { TX_TIPOS, tipoCheckSql } = require('./schemas')

// ── Ubicación del archivo ─────────────────────────────────────────────────────
// Antes era `path.join(__dirname, 'data')` fijo: importar el módulo (o
// `require('./server')` desde una prueba) creaba `data/parsing.db` DENTRO del
// repo y toda prueba de rutas escribía sobre una base real compartida.
//
// `PARSING_DATA_DIR=:memory:` da una base efímera por proceso, que es lo que
// una prueba quiere.

/** Valor crudo de la variable de entorno que decide dónde vive la base. */
function rawDataDirEnv() {
  return process.env.PARSING_DATA_DIR || process.env.DATA_DIR || ''
}

const IN_MEMORY = rawDataDirEnv().trim() === ':memory:'

/**
 * Directorio de datos. `config.js` es la fuente única de configuración; si por
 * lo que sea no está disponible, se lee la variable de entorno directamente en
 * vez de dejar la base sin sitio.
 */
function resolveDataDir() {
  if (IN_MEMORY) return null
  const raw = rawDataDirEnv().trim()
  if (raw) return path.resolve(raw)
  try {
    const cfg = require('./config')
    if (cfg && cfg.DATA_DIR) return cfg.DATA_DIR
  } catch {
    // config.js ausente o roto: no es motivo para no arrancar.
  }
  return path.join(__dirname, 'data')
}

const DATA_DIR = resolveDataDir()
const DB_FILE  = IN_MEMORY ? ':memory:' : path.join(DATA_DIR, 'parsing.db')

if (!IN_MEMORY) fs.mkdirSync(DATA_DIR, { recursive: true })

const db = new Database(DB_FILE)

db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

// ── Esquema base (migración 1) ────────────────────────────────────────────────
// NO EDITAR. Cambiar el esquema = añadir una migración nueva al final del array.
// Los CHECK se derivan de las fuentes únicas, nunca se escriben a mano: el
// literal `CHECK(file_type IN ('csv','pdf','xls'))` que había aquí es la mitad
// del bug que hacía que un 'xlsx' sin normalizar reventara el INSERT.

const BASE_SCHEMA = `
  -- ── Bank statements ────────────────────────────────────────────────────────
  CREATE TABLE IF NOT EXISTS bank_statements (
    id                       INTEGER PRIMARY KEY AUTOINCREMENT,
    source_file              TEXT    NOT NULL,
    banco                    TEXT,                     -- id canónico de banks.js
    cuenta                   TEXT,
    moneda                   TEXT    DEFAULT 'DOP',
    fecha_corte              TEXT,                     -- YYYY-MM-DD
    mes_estado               TEXT,                     -- YYYY-MM
    -- 'xlsx' se almacena como 'xls'. La normalización NO vive en una ruta:
    -- es normalizeFileType() de file-types.js, y persistStatement() la aplica.
    file_type                TEXT    ${fileTypeCheckSql('file_type')},
    bank_id                  TEXT,
    card_type                TEXT,
    card_last4               TEXT,
    billing_fecha_limite     TEXT,                     -- YYYY-MM-DD
    billing_pago_minimo_dop  REAL,
    billing_pago_minimo_usd  REAL,
    billing_balance_corte_dop REAL,
    billing_balance_corte_usd REAL,
    tx_count                 INTEGER DEFAULT 0,
    parsed_at                TEXT    DEFAULT (datetime('now'))
  );

  -- ── Bank transactions ───────────────────────────────────────────────────────
  CREATE TABLE IF NOT EXISTS bank_transactions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    statement_id  INTEGER NOT NULL REFERENCES bank_statements(id) ON DELETE CASCADE,
    fecha         TEXT    NOT NULL,                    -- DD/MM/YYYY
    fecha_us      TEXT,                                -- MM/DD/YYYY
    concepto      TEXT    NOT NULL,
    monto         REAL    NOT NULL,
    moneda        TEXT    DEFAULT 'DOP',
    tarjeta_cuenta TEXT,
    destino       TEXT,
    total         REAL,
    banco         TEXT,
    tipo          TEXT    ${tipoCheckSql('tipo')}
  );

  -- ── Invoices ────────────────────────────────────────────────────────────────
  CREATE TABLE IF NOT EXISTS invoices (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    source_file        TEXT    NOT NULL,
    provider           TEXT,                           -- e.g. 'altice', 'claro'
    template           TEXT,                           -- template/slug used for parsing
    fecha_vencimiento  TEXT,                           -- DD/MM/YYYY
    monto_factura      REAL,
    balance            REAL,
    parsed_at          TEXT    DEFAULT (datetime('now'))
  );

  -- ── Purchase order extractions (client POs, AI vision) ─────────────────────
  CREATE TABLE IF NOT EXISTS purchase_orders_extractions (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    source_file        TEXT    NOT NULL,
    cliente_email      TEXT,                           -- sender's email, passthrough from caller
    po_number          TEXT,
    cliente_nombre     TEXT,
    fecha_orden        TEXT,                           -- YYYY-MM-DD
    fecha_entrega      TEXT,                           -- YYYY-MM-DD
    monto_estimado     REAL,
    lineas_count       INTEGER DEFAULT 0,
    extraction_result  TEXT,                           -- full JSON response, for audit
    parsed_at          TEXT    DEFAULT (datetime('now'))
  );
`

// ── Utilidades de introspección ───────────────────────────────────────────────

/** ¿Existe la tabla? */
function tableExists(name, database = db) {
  return Boolean(
    database.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
  )
}

/** Nombres de columna de una tabla ('' si no existe). */
function columnNames(table, database = db) {
  if (!tableExists(table, database)) return []
  return database.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)
}

/**
 * `ALTER TABLE ... ADD COLUMN` idempotente: no hace nada si la columna ya está.
 * Esta es la pieza que faltaba el día del incidente.
 * @returns {boolean} true si realmente añadió la columna.
 */
function addColumnIfMissing(table, column, decl, database = db) {
  if (!tableExists(table, database)) return false
  if (columnNames(table, database).includes(column)) return false
  database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
  return true
}

/**
 * `CREATE INDEX IF NOT EXISTS` que primero comprueba que la tabla y TODAS las
 * columnas existan.
 *
 * No es paranoia gratuita: una migración que da por hecha una columna es
 * exactamente la forma que tomó el incidente que este archivo arregla. Un
 * `CREATE INDEX` sobre una columna ausente lanza, la migración entera falla, y
 * como `db.js` se importa en el nivel superior de las rutas, el servicio no
 * arranca. Sobre una base vieja de forma inesperada preferimos un índice que
 * falta (más lento) a un proceso que no levanta.
 *
 * @returns {boolean} true si el índice existe al salir.
 */
function createIndexIfColumnsExist(name, table, columns, database = db) {
  if (!tableExists(table, database)) {
    console.warn(`[db] índice ${name} omitido: la tabla ${table} no existe`)
    return false
  }
  const present = columnNames(table, database)
  const missing = columns.filter(c => !present.includes(c))
  if (missing.length) {
    console.warn(`[db] índice ${name} omitido: a ${table} le faltan las columnas ${missing.join(', ')}`)
    return false
  }
  database.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${columns.join(', ')})`)
  return true
}

// ── Migraciones ───────────────────────────────────────────────────────────────

/**
 * Cada entrada: { version, name, up(database) }.
 * `version` es estrictamente creciente y corresponde al valor que queda en
 * `PRAGMA user_version` después de aplicarla.
 *
 * REGLAS:
 *   - Una migración ya publicada NUNCA se edita. Se añade otra.
 *   - `up()` debe poder correr dos veces sin romper (idempotente).
 *   - No hacer `DELETE` de datos del usuario dentro de una migración.
 */
const MIGRATIONS = [
  {
    version: 1,
    name: 'base schema',
    up(database) {
      database.exec(BASE_SCHEMA)
    },
  },
  {
    version: 2,
    name: 'purchase_orders_extractions: cliente_rnc + direcciones',
    up(database) {
      // El parche a mano del commit 2724253, ahora como migración de verdad.
      addColumnIfMissing('purchase_orders_extractions', 'cliente_rnc',           'TEXT', database)
      addColumnIfMissing('purchase_orders_extractions', 'direccion_envio',       'TEXT', database)
      addColumnIfMissing('purchase_orders_extractions', 'direccion_facturacion', 'TEXT', database)
    },
  },
  {
    version: 3,
    name: 'índices de dedup y de retención',
    up(database) {
      // ── Por qué NO son UNIQUE ───────────────────────────────────────────────
      // Un índice UNIQUE sobre la clave de negocio no se puede crear sobre una
      // base que ya tenga duplicados sin BORRAR filas primero, y borrar filas de
      // una base de auditoría financiera dentro de una migración automática no
      // es una decisión que le corresponda al código.
      //
      // Además sería, en esta tabla, medio inútil: en SQLite dos NULL no chocan
      // en un índice UNIQUE, y `banco`, `cuenta` y `fecha_corte` son NULL en
      // buena parte de las filas reales (un CSV sin cabecera de banco, un PDF
      // sin fecha de corte legible). O sea, las filas que más se duplican son
      // justo las que un UNIQUE dejaría pasar.
      //
      // Camino elegido: índice NO único + detección explícita en el INSERT
      // (`persistStatement`), que compara con `IS` y por tanto sí trata
      // NULL = NULL. Da dedup real desde la primera ejecución, sobre bases
      // sucias, y sin borrar nada. `findDuplicateStatements()` reporta lo que ya
      // esté duplicado para que el dueño decida; el día que decida limpiarlo, la
      // migración 4 puede convertir estos índices en UNIQUE.
      //
      // La FK ON DELETE CASCADE sin índice en la columna hija obliga a un scan
      // completo de bank_transactions por cada statement borrado.
      const idx = (name, table, cols) => createIndexIfColumnsExist(name, table, cols, database)

      idx('idx_bank_statements_dedup',      'bank_statements',   ['banco', 'cuenta', 'fecha_corte', 'file_type', 'tx_count'])
      idx('idx_bank_statements_parsed_at',  'bank_statements',   ['parsed_at'])
      idx('idx_bank_transactions_statement','bank_transactions', ['statement_id'])
      idx('idx_bank_transactions_dedup',    'bank_transactions', ['statement_id', 'fecha', 'concepto', 'monto', 'destino'])
      idx('idx_invoices_source',            'invoices',          ['source_file', 'fecha_vencimiento'])
      idx('idx_invoices_parsed_at',         'invoices',          ['parsed_at'])
      idx('idx_po_dedup',                   'purchase_orders_extractions', ['po_number', 'cliente_email'])
      idx('idx_po_parsed_at',               'purchase_orders_extractions', ['parsed_at'])
    },
  },
]

/** Versión de esquema que este código espera. */
const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

/**
 * Aplica las migraciones pendientes. Cada una va en su propia transacción junto
 * con el bump de `user_version`, así que una que falle no deja la base a medias
 * ni marca como aplicado lo que no lo está.
 * @returns {number} la versión resultante.
 */
function migrate(database = db) {
  let current = database.pragma('user_version', { simple: true }) || 0

  for (const m of MIGRATIONS) {
    if (m.version <= current) continue
    const step = database.transaction(() => {
      m.up(database)
      database.pragma(`user_version = ${m.version}`)
    })
    try {
      step()
    } catch (e) {
      e.message = `db migration ${m.version} (${m.name}) failed: ${e.message}`
      throw e
    }
    current = m.version
  }
  return current
}

/**
 * Avisa si el CHECK grabado en la tabla ya no coincide con las listas de las
 * que debería derivarse. Ocurre cuando alguien añade un valor a
 * STORED_FILE_TYPES o a TX_TIPOS sin escribir la migración que reconstruye la
 * tabla: SQLite no sabe alterar un CHECK. No lanza —el servicio sigue siendo
 * usable— pero deja de ser una divergencia silenciosa.
 */
function assertConstraintsMatchSources(database = db) {
  const problems = []
  // Se quita TODO el espacio en blanco, no solo se colapsa: una base vieja pudo
  // grabar el CHECK sin espacio tras las comas y eso no es una divergencia real.
  const squish = s => String(s || '').replace(/\s+/g, '')

  const checks = [
    { table: 'bank_statements',   expected: fileTypeCheckSql('file_type'), source: 'file-types.js STORED_FILE_TYPES' },
    { table: 'bank_transactions', expected: tipoCheckSql('tipo'),          source: 'schemas.js TX_TIPOS' },
  ]

  for (const { table, expected, source } of checks) {
    const row = database
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(table)
    if (!row) continue
    if (!squish(row.sql).includes(squish(expected))) {
      problems.push(
        `[db] La tabla '${table}' tiene un CHECK que ya no coincide con ${source}. ` +
        `Esperado: ${expected}. SQLite no puede alterar un CHECK: hace falta una ` +
        `migración que reconstruya la tabla (create-copy-drop-rename).`
      )
    }
  }
  for (const p of problems) console.warn(p)
  return problems
}

migrate()
assertConstraintsMatchSources()

// ── Escritura atómica de un estado + sus transacciones ────────────────────────

const _insertStatement = db.prepare(`
  INSERT INTO bank_statements (
    source_file, banco, cuenta, moneda, fecha_corte, mes_estado,
    file_type, bank_id, card_type, card_last4,
    billing_fecha_limite, billing_pago_minimo_dop, billing_pago_minimo_usd,
    billing_balance_corte_dop, billing_balance_corte_usd, tx_count
  ) VALUES (
    @source_file, @banco, @cuenta, @moneda, @fecha_corte, @mes_estado,
    @file_type, @bank_id, @card_type, @card_last4,
    @billing_fecha_limite, @billing_pago_minimo_dop, @billing_pago_minimo_usd,
    @billing_balance_corte_dop, @billing_balance_corte_usd, @tx_count
  )
`)

const _insertTx = db.prepare(`
  INSERT INTO bank_transactions (
    statement_id, fecha, fecha_us, concepto, monto, moneda,
    tarjeta_cuenta, destino, total, banco, tipo
  ) VALUES (
    @statement_id, @fecha, @fecha_us, @concepto, @monto, @moneda,
    @tarjeta_cuenta, @destino, @total, @banco, @tipo
  )
`)

// `IS` en vez de `=` a propósito: en SQLite `NULL = NULL` es NULL (falso), y las
// filas que más se duplican son justo las que tienen banco/cuenta/fecha_corte
// en NULL. `IS` sí compara NULL con NULL.
const _findStatementByKey = db.prepare(`
  SELECT id, tx_count, parsed_at
    FROM bank_statements
   WHERE banco       IS @banco
     AND cuenta      IS @cuenta
     AND fecha_corte IS @fecha_corte
     AND file_type   IS @file_type
     AND tx_count    IS @tx_count
   ORDER BY id
   LIMIT 1
`)

/** Id canónico del banco, conservando el valor original si no se reconoce. */
function canonicalBanco(value) {
  if (value === null || value === undefined || value === '') return null
  return bankId(value) || String(value)
}

/**
 * Normaliza el `file_type` antes de tocar la base.
 * Lanza en vez de dejar que el CHECK reviente dentro de un `catch` de una ruta:
 * un 'xlsx' sin normalizar producía un warn en consola y un `statementId: null`
 * con HTTP 200, indistinguible de un dry-run correcto.
 */
function normalizeStatementFileType(value) {
  if (value === null || value === undefined || value === '') return null
  const ft = normalizeFileType(value)
  if (!ft) {
    const err = new Error(
      `file_type inválido: ${JSON.stringify(value)}. Valores almacenables: ${STORED_FILE_TYPES.join(', ')} ` +
      `(usa normalizeFileType() de file-types.js; 'xlsx' → 'xls').`
    )
    err.code   = 'INVALID_FILE_TYPE'
    err.status = 400
    throw err
  }
  return ft
}

/**
 * Clave de negocio de un estado de cuenta.
 *
 * Es DELIBERADAMENTE conservadora: incluye `tx_count`, así que un archivo
 * reprocesado con un parser mejorado que ahora extrae más filas cuenta como un
 * estado distinto y se guarda. Preferimos un duplicado detectable a perder una
 * versión mejor del mismo estado.
 *
 * NO incluye `source_file`: el mismo estado llega con nombres de archivo
 * distintos según de dónde se descargue.
 */
function statementBusinessKey(row) {
  return {
    banco:       row.banco       ?? null,
    cuenta:      row.cuenta      ?? null,
    fecha_corte: row.fecha_corte ?? null,
    file_type:   row.file_type   ?? null,
    tx_count:    row.tx_count    ?? 0,
  }
}

/**
 * Persiste un estado de cuenta Y sus transacciones en UNA SOLA transacción.
 *
 * Existe porque las rutas hacían dos operaciones separadas y no atómicas: si el
 * proceso moría entre ambas quedaba un `bank_statements` con `tx_count` poblado
 * y cero filas en `bank_transactions` — dato corrupto que ninguna validación
 * detecta. Aquí o entran las dos cosas o no entra ninguna.
 *
 * Además:
 *   - `tx_count` se DERIVA de `transactions.length` cuando se pasa el array, así
 *     que el desajuste tx_count/filas es estructuralmente imposible. (Si se
 *     omite `transactions` por completo — el caso de `routes/pipeline.js`, que
 *     hoy solo guarda la cabecera — se respeta el `tx_count` que venga.)
 *   - `file_type` pasa por `normalizeFileType()` ('xlsx' → 'xls').
 *   - `banco` / `bank_id` se normalizan al id canónico de `banks.js`.
 *   - `monto` y `total` pasan por `round2()` de `money.js`.
 *   - DEDUP: si ya existe un estado con la misma clave de negocio no se inserta
 *     nada y se devuelve el id existente con `deduped: true`.
 *
 * @param {object}   payload
 * @param {object}   payload.statement       Columnas de `bank_statements`.
 *        {string}   .source_file            (requerido)
 *        {?string}  .banco .cuenta .moneda .fecha_corte .mes_estado
 *        {?string}  .file_type              'csv'|'pdf'|'xls'|'xlsx' (se normaliza)
 *        {?string}  .bank_id .card_type .card_last4 .billing_fecha_limite
 *        {?number}  .billing_pago_minimo_dop .billing_pago_minimo_usd
 *        {?number}  .billing_balance_corte_dop .billing_balance_corte_usd
 *        {?number}  .tx_count               solo se usa si se omite `transactions`
 * @param {object[]} [payload.transactions]  Filas de `bank_transactions`.
 * @param {object}   [payload.options]
 * @param {boolean}  [payload.options.dedup=true]  false = insertar siempre.
 * @returns {{ statementId:number, txCount:number, deduped:boolean, source_file:string }}
 */
const persistStatement = db.transaction(({ statement, transactions, options } = {}) => {
  if (!statement || typeof statement !== 'object') {
    throw new TypeError('persistStatement({ statement, transactions }): `statement` es requerido')
  }
  if (!statement.source_file) {
    throw new TypeError('persistStatement: `statement.source_file` es requerido')
  }

  const hasRows = Array.isArray(transactions)
  const rows    = hasRows ? transactions : []
  const dedup   = options?.dedup !== false

  const fields = {
    source_file:               String(statement.source_file),
    banco:                     canonicalBanco(statement.banco),
    cuenta:                    statement.cuenta                    ?? null,
    moneda:                    statement.moneda                    ?? 'DOP',
    fecha_corte:               statement.fecha_corte               ?? null,
    mes_estado:                statement.mes_estado                ?? null,
    file_type:                 normalizeStatementFileType(statement.file_type),
    bank_id:                   statement.bank_id ? (bankId(statement.bank_id) || String(statement.bank_id)) : null,
    card_type:                 statement.card_type                 ?? null,
    card_last4:                statement.card_last4                ?? null,
    billing_fecha_limite:      statement.billing_fecha_limite      ?? null,
    billing_pago_minimo_dop:   statement.billing_pago_minimo_dop   ?? null,
    billing_pago_minimo_usd:   statement.billing_pago_minimo_usd   ?? null,
    billing_balance_corte_dop: statement.billing_balance_corte_dop ?? null,
    billing_balance_corte_usd: statement.billing_balance_corte_usd ?? null,
    tx_count:                  hasRows ? rows.length : (statement.tx_count ?? 0),
  }

  if (dedup) {
    const existing = _findStatementByKey.get(statementBusinessKey(fields))
    if (existing) {
      return {
        statementId: existing.id,
        txCount:     existing.tx_count,
        deduped:     true,
        source_file: fields.source_file,
      }
    }
  }

  const info        = _insertStatement.run(fields)
  const statementId = Number(info.lastInsertRowid)

  for (const row of rows) {
    _insertTx.run({
      statement_id:   statementId,
      fecha:          row.fecha          || null,
      fecha_us:       row.fecha_us       || null,
      concepto:       row.concepto       || '',
      monto:          round2(Number(row.monto ?? 0)),
      moneda:         row.moneda         || 'DOP',
      tarjeta_cuenta: row.tarjeta_cuenta || null,
      destino:        row.destino        || null,
      total:          row.total === null || row.total === undefined ? null : round2(Number(row.total)),
      banco:          canonicalBanco(row.banco),
      tipo:           row.tipo           || null,
    })
  }

  return {
    statementId,
    txCount:     fields.tx_count,
    deduped:     false,
    source_file: fields.source_file,
  }
})

// ── Dedup: reporte sobre lo que ya está duplicado ─────────────────────────────

/**
 * Grupos de `bank_statements` que comparten clave de negocio.
 * Herramienta de diagnóstico para el dueño del servicio: `persistStatement()`
 * impide duplicados NUEVOS, pero los que ya existen siguen ahí y borrarlos es
 * una decisión de producto, no del código.
 * @returns {Array<{banco,cuenta,fecha_corte,file_type,tx_count,n,ids:number[]}>}
 */
function findDuplicateStatements(database = db) {
  return database.prepare(`
    SELECT banco, cuenta, fecha_corte, file_type, tx_count,
           COUNT(*) AS n,
           GROUP_CONCAT(id) AS ids
      FROM bank_statements
     GROUP BY banco, cuenta, fecha_corte, file_type, tx_count
    HAVING COUNT(*) > 1
     ORDER BY n DESC, banco, cuenta
  `).all().map(r => ({ ...r, ids: String(r.ids).split(',').map(Number) }))
}

// ── Retención ─────────────────────────────────────────────────────────────────

/**
 * Borra todo lo parseado hace más de `days` días.
 *
 * NO se ejecuta sola y NO debe engancharse a un cron sin decisión del dueño:
 * esta base es la única copia de auditoría de por qué un archivo se parseó como
 * se parseó.
 *
 * `bank_transactions` desaparece por la FK ON DELETE CASCADE.
 *
 * @param {number} days
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun=false] true = solo contar, no borrar.
 * @returns {{days:number, dryRun:boolean, cutoff:string,
 *            bank_statements:number, bank_transactions:number,
 *            invoices:number, purchase_orders_extractions:number}}
 */
function purgeOlderThan(days, opts = {}) {
  const n = Number(days)
  if (!Number.isFinite(n) || n <= 0) {
    throw new TypeError('purgeOlderThan(days): `days` debe ser un número positivo')
  }
  const dryRun = Boolean(opts.dryRun)
  const cutoff = db
    .prepare(`SELECT datetime('now', ?) AS c`)
    .get(`-${Math.floor(n)} days`).c

  const count = (table) =>
    db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE parsed_at < ?`).get(cutoff).n

  const txCount = db.prepare(`
    SELECT COUNT(*) AS n
      FROM bank_transactions t
      JOIN bank_statements s ON s.id = t.statement_id
     WHERE s.parsed_at < ?
  `).get(cutoff).n

  const result = {
    days: Math.floor(n),
    dryRun,
    cutoff,
    bank_statements:             count('bank_statements'),
    bank_transactions:           txCount,
    invoices:                    count('invoices'),
    purchase_orders_extractions: count('purchase_orders_extractions'),
  }

  if (dryRun) return result

  db.transaction(() => {
    db.prepare(`DELETE FROM bank_statements             WHERE parsed_at < ?`).run(cutoff)
    db.prepare(`DELETE FROM invoices                    WHERE parsed_at < ?`).run(cutoff)
    db.prepare(`DELETE FROM purchase_orders_extractions WHERE parsed_at < ?`).run(cutoff)
  })()

  return result
}

/**
 * Vacía `extraction_result` (el JSON completo de la extracción con IA) en las
 * órdenes de compra de más de `days` días, CONSERVANDO las columnas
 * normalizadas. Reduce la superficie de datos personales duplicados sin perder
 * el registro de auditoría.
 *
 * Igual que `purgeOlderThan`: no se ejecuta sola.
 * @returns {{days:number, dryRun:boolean, cutoff:string, rows:number}}
 */
function purgeExtractionResults(days, opts = {}) {
  const n = Number(days)
  if (!Number.isFinite(n) || n <= 0) {
    throw new TypeError('purgeExtractionResults(days): `days` debe ser un número positivo')
  }
  const dryRun = Boolean(opts.dryRun)
  const cutoff = db
    .prepare(`SELECT datetime('now', ?) AS c`)
    .get(`-${Math.floor(n)} days`).c

  const rows = db.prepare(`
    SELECT COUNT(*) AS n FROM purchase_orders_extractions
     WHERE parsed_at < ? AND extraction_result IS NOT NULL
  `).get(cutoff).n

  if (!dryRun) {
    db.prepare(`
      UPDATE purchase_orders_extractions
         SET extraction_result = NULL
       WHERE parsed_at < ? AND extraction_result IS NOT NULL
    `).run(cutoff)
  }

  return { days: Math.floor(n), dryRun, cutoff, rows }
}

// ── Export ────────────────────────────────────────────────────────────────────
// El export sigue siendo la instancia de better-sqlite3: `require('./db')` tiene
// que seguir dando `.prepare()`, `.transaction()`, `.close()` y `.open` tal cual
// (server.js los usa para el graceful shutdown y todas las rutas hacen
// `db.prepare(...)`). Las funciones nuevas cuelgan de ella.

Object.assign(db, {
  DATA_DIR,
  DB_FILE,
  IN_MEMORY,
  SCHEMA_VERSION,
  MIGRATIONS,
  migrate,
  assertConstraintsMatchSources,
  tableExists,
  columnNames,
  addColumnIfMissing,
  createIndexIfColumnsExist,
  persistStatement,
  statementBusinessKey,
  findDuplicateStatements,
  purgeOlderThan,
  purgeExtractionResults,
  /** Cierra la base. Alias explícito para el graceful shutdown de server.js. */
  closeDatabase() {
    if (db.open) db.close()
  },
})

module.exports = db
