'use strict'
/**
 * file-types.js — la ÚNICA definición de qué extensiones acepta el servicio y
 * de cómo se normalizan antes de tocar la base de datos.
 *
 * Existe por un bug concreto: `routes/pipeline.js` insertaba la extensión cruda
 * ('xlsx') en una columna con `CHECK(file_type IN ('csv','pdf','xls'))`. El
 * INSERT lanzaba, un `catch` lo tragaba con un `console.warn`, y la respuesta
 * salía con HTTP 200 y `statementId: null` — indistinguible de un dry-run
 * exitoso. La normalización existía, pero vivía dentro de `routes/bank-statements.js`
 * en vez de en un lugar único, así que la otra ruta no la tenía.
 *
 * El `CHECK` de db.js y el `enum` de schemas.js deben derivarse de
 * STORED_FILE_TYPES, nunca escribirse a mano.
 */

/** Extensiones que un cliente puede subir. */
const UPLOAD_EXTENSIONS = ['pdf', 'csv', 'xls', 'xlsx', 'xml', 'png', 'jpg', 'jpeg']

/** Extensiones aceptadas por las rutas de estados de cuenta (`/pipeline`, `/bank-statements`). */
const STATEMENT_EXTENSIONS = ['pdf', 'csv', 'xls', 'xlsx']

/**
 * Valores permitidos en la columna `file_type`. Deliberadamente más corto que
 * la lista de extensiones: 'xlsx' se almacena como 'xls'.
 */
const STORED_FILE_TYPES = ['csv', 'pdf', 'xls']

/** Extensión en minúsculas de un nombre de archivo, sin el punto. '' si no tiene. */
function extensionOf(fileName) {
  const m = String(fileName || '').match(/\.([^.\\/]+)$/)
  return m ? m[1].toLowerCase() : ''
}

/**
 * Extensión → valor válido para la columna `file_type`, o null si no hay
 * equivalencia. Devolver null en vez de adivinar es deliberado: el llamador
 * debe decidir explícitamente qué hacer, no insertar un valor que viole el CHECK.
 */
function normalizeFileType(extOrFileName) {
  const raw = String(extOrFileName || '').toLowerCase()
  const ext = raw.includes('.') ? extensionOf(raw) : raw
  if (ext === 'xlsx') return 'xls'
  return STORED_FILE_TYPES.includes(ext) ? ext : null
}

/** Cláusula CHECK de SQLite derivada de STORED_FILE_TYPES. */
function fileTypeCheckSql(column = 'file_type') {
  return `CHECK(${column} IN (${STORED_FILE_TYPES.map(t => `'${t}'`).join(', ')}))`
}

module.exports = {
  UPLOAD_EXTENSIONS,
  STATEMENT_EXTENSIONS,
  STORED_FILE_TYPES,
  extensionOf,
  normalizeFileType,
  fileTypeCheckSql,
}
