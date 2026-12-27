'use strict'
/**
 * routes/_http.js — helpers compartidos por la capa de rutas.
 *
 * Existe por tres motivos concretos, todos verificados en el código anterior:
 *
 *  1. Cada ruta hacía `res.status(...).json({ error: e.message })` a mano. Para
 *     los 5xx eso serializaba mensajes de `better-sqlite3` (rutas del disco,
 *     nombres de columna) directo al cliente — `bank-statements.js:104-105`,
 *     `invoices.js:91` y `purchase-orders.js:95`. Ahora las rutas LANZAN, y el
 *     manejador central de `server.js` decide: 4xx con `err.expose === true`
 *     muestra el mensaje; cualquier otra cosa es un 500 genérico + log interno.
 *
 *  2. Los parsers van a devolver `warnings: [{code, detail}]` y `verification`.
 *     Deben viajar en el JSON de respuesta SIN cambiar el código de estado
 *     (romper un 200 en 422 rompería a los clientes vivos). `attachWarnings()`
 *     lo hace de forma defensiva: si el parser aún no los emite, no aparece
 *     nada en la respuesta.
 *
 *  3. `?dryRun=` se parseaba como `if (!dryRun || dryRun === 'false')`, que
 *     trataba `0` y `no` como VERDADEROS y `?dryRun` (vacío) como falso.
 *     `parseBoolFlag()` usa listas explícitas y rechaza con 400 lo que no
 *     reconoce, en vez de adivinar.
 */

let config = {}
try { config = require('../config') } catch { config = {} }

// ── Errores ───────────────────────────────────────────────────────────────────

/**
 * Construye un Error para el manejador central de server.js.
 *
 * @param {number} status  código HTTP (usar 4xx para errores del cliente)
 * @param {string} message mensaje. Sólo se muestra al cliente si `expose`.
 * @param {object} [opts]
 * @param {string} [opts.code]   código estable, legible por máquina
 * @param {boolean} [opts.expose] por defecto: true para 4xx, false para 5xx
 * @param {Error}  [opts.cause]  error original, para el log del servidor
 */
function httpError(status, message, opts = {}) {
  const err = new Error(message)
  err.status = status
  err.expose = opts.expose !== undefined ? opts.expose : status < 500
  if (opts.code)  err.code  = opts.code
  if (opts.cause) err.cause = opts.cause
  return err
}

/**
 * 5xx: nunca filtra el mensaje interno al cliente (`expose: false`), pero deja
 * el original como `cause` para que el manejador central lo registre entero.
 */
function serverError(message, cause) {
  return httpError(500, message, { expose: false, cause })
}

// ── warnings[] / verification ────────────────────────────────────────────────

/**
 * Copia `warnings` y `verification` del resultado de un parser al payload de
 * respuesta, si los trae. NO toca el código de estado: un warning es
 * información adicional sobre un resultado que sigue siendo válido.
 *
 * Códigos acordados con los parsers: VERIFICATION_MISMATCH, DATE_OUT_OF_PERIOD,
 * SIGN_UNDETERMINED, NO_CUTOFF_DATE, CURRENCY_ASSUMED, DEDUP_DROPPED,
 * EXTRACTION_TRUNCATED.
 *
 * @param {object} payload  el objeto que se va a serializar como respuesta
 * @param {...object} sources resultados de parser de los que extraer
 * @returns {object} el mismo `payload`, mutado
 */
function attachWarnings(payload, ...sources) {
  const warnings = []
  for (const src of sources) {
    if (src?.warnings?.length) warnings.push(...src.warnings)
    if (src?.verification && payload.verification === undefined) {
      payload.verification = src.verification
    }
  }
  if (warnings.length) payload.warnings = warnings
  return payload
}

// ── Parseo de parámetros ─────────────────────────────────────────────────────

// `?dryRun` a secas llega como '' en Express: es la forma habitual de activar
// un flag booleano en una query string, así que cuenta como verdadero.
const TRUE_VALUES  = new Set(['', 'true', '1', 'yes', 'y', 'on'])
const FALSE_VALUES = new Set(['false', '0', 'no', 'n', 'off'])

/**
 * Interpreta un flag booleano de query string o de cuerpo multipart.
 * Lanza 400 ante cualquier valor que no esté en las listas — adivinar es
 * exactamente lo que hacía que `?dryRun=0` activara el dry-run.
 *
 * @param {string} name  nombre del parámetro, para el mensaje de error
 * @param {*} raw        valor crudo
 * @param {boolean} [fallback=false] valor cuando el parámetro no viene
 */
function parseBoolFlag(name, raw, fallback = false) {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'boolean') return raw
  if (Array.isArray(raw)) {
    throw httpError(400, `Parameter "${name}" was sent more than once; send it exactly once.`, { code: 'INVALID_PARAM' })
  }
  const v = String(raw).trim().toLowerCase()
  if (TRUE_VALUES.has(v))  return true
  if (FALSE_VALUES.has(v)) return false
  throw httpError(
    400,
    `Invalid value for "${name}": ${JSON.stringify(String(raw))}. Use one of true/1/yes/on or false/0/no/off.`,
    { code: 'INVALID_PARAM' },
  )
}

/**
 * Un campo de texto opcional que debe ser string. Devuelve null si no viene.
 * Lanza 400/413 si el tipo es incorrecto o excede `maxBytes`.
 */
function optionalString(name, raw, { maxBytes = 0, status = 400 } = {}) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw httpError(status, `Field "${name}" must be a string.`, { code: 'INVALID_FIELD' })
  }
  if (maxBytes && Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw httpError(413, `Field "${name}" exceeds the ${maxBytes}-byte limit.`, { code: 'FIELD_TOO_LARGE' })
  }
  return raw
}

// ── Header administrativo ────────────────────────────────────────────────────

/**
 * `x-admin-key` protege las operaciones que NO son "parsear el archivo que
 * subí": recargar templates desde disco (cambia el comportamiento de todas las
 * peticiones posteriores del proceso) y sustituir el prompt/esquema que se
 * envía a Claude facturado al operador. Antes ambas cosas se hacían con la
 * misma autorización que un parseo normal — es decir, ninguna en el despliegue
 * por defecto, que no configura API_KEY.
 *
 * FALLA CERRADO a propósito: si ADMIN_API_KEY no está configurada, estas
 * operaciones se rechazan con 403 en vez de quedar abiertas. Documentado en
 * .env.example → ADMIN_API_KEY (pendiente: lo escribe el dueño del repo).
 *
 * Se lee vía config si algún día lo expone; si no, de process.env. No se
 * cachea para que rotar el secreto en caliente surta efecto.
 */
function adminKey() {
  const fromConfig = config && typeof config.ADMIN_API_KEY === 'string' ? config.ADMIN_API_KEY : ''
  return String(fromConfig || process.env.ADMIN_API_KEY || '').trim()
}

/** Comparación en tiempo constante, insensible a la longitud. */
function adminKeyMatches(provided) {
  const expected = adminKey()
  if (!expected || !provided) return false
  const crypto = require('crypto')
  const h = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest()
  return crypto.timingSafeEqual(h(provided), h(expected))
}

/**
 * Lanza 403 salvo que la petición traiga un `x-admin-key` válido.
 * @param {import('express').Request} req
 * @param {string} what descripción de la operación, para el mensaje
 */
function requireAdmin(req, what) {
  if (!adminKey()) {
    throw httpError(403, `${what} requires an administrative key, and ADMIN_API_KEY is not configured on this deployment.`, { code: 'ADMIN_KEY_NOT_CONFIGURED' })
  }
  if (!adminKeyMatches(req.get('x-admin-key'))) {
    throw httpError(403, `${what} requires a valid x-admin-key header.`, { code: 'ADMIN_KEY_REQUIRED' })
  }
}

/** Middleware equivalente a requireAdmin(), para montar en una ruta entera. */
const adminOnly = (what) => (req, _res, next) => {
  try { requireAdmin(req, what); next() } catch (e) { next(e) }
}

module.exports = {
  httpError,
  serverError,
  attachWarnings,
  parseBoolFlag,
  optionalString,
  requireAdmin,
  adminOnly,
  adminKeyConfigured: () => Boolean(adminKey()),
}
