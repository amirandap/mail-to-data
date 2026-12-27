'use strict'
/**
 * routes/_upload.js — la ÚNICA capa de subida de archivos del servicio.
 *
 * Antes de este módulo la capa de rutas tenía, contados uno por uno:
 *   • 7 instancias de `multer({...})` con límites divergentes y sin justificar
 *     (25 MB en pipeline/bank-statements/receipts/invoice-qr, 15 MB en
 *     invoices/purchase-orders, 2 MB en invoice-xml);
 *   • 5 `fileFilter` idénticos;
 *   • 8 copias del regex `(x.match(/\.([^.]+)$/)?.[1] || '').toLowerCase()`;
 *   • 7 guardas `if (!req.file)` con DOS textos de error distintos;
 *   • 4 definiciones byte a byte idénticas de `cleanup()`;
 *   • 21 llamadas manuales a `cleanup()`.
 *
 * Tres bugs concretos vivían en esa duplicación:
 *
 *   1. `limits` sólo acotaba `fileSize`. Sin `files`, `fields`, `parts` ni
 *      `fieldSize`, un multipart con 10.000 campos de 1 MB pasaba el filtro
 *      entero: el límite de tamaño de archivo no acota el resto del cuerpo.
 *      `makeUpload()` fija los seis límites siempre.
 *
 *   2. `cleanup()` se llamaba a mano en cada salida. En `receipts.js:73` la
 *      rama `pdf-receipt` no tenía try/catch, así que una excepción de
 *      `parseOne()` salía ANTES del `cleanup()` y dejaba el PDF (hasta 25 MB)
 *      huérfano en `os.tmpdir()` para siempre — un atacante llena el disco
 *      subiendo PDFs que revienten ese parser. `autoCleanup` lo registra en
 *      `res.on('finish'|'close')`, así que el borrado ocurre en TODA ruta de
 *      salida, excepciones y desconexiones del cliente incluidas.
 *
 *   3. `dest: os.tmpdir()` dejaba estados de cuenta y facturas con RNC en el
 *      directorio temporal GLOBAL con permisos por defecto, legibles por
 *      cualquier usuario de la máquina. Aquí se usa un subdirectorio propio
 *      creado con `fs.mkdtempSync` en modo 0700, y el nombre en disco se deriva
 *      de bytes aleatorios + la extensión ya validada — nunca de
 *      `originalname`, que es texto controlado por el cliente.
 */

const crypto = require('crypto')
const fs     = require('fs')
const os     = require('os')
const path   = require('path')
const multer = require('multer')

const { extensionOf } = require('../file-types')
const { httpError }   = require('./_http')

// config.js es propiedad de otro módulo; si por lo que sea no está disponible,
// estos límites locales mantienen el servicio arrancable con los mismos valores.
const MB = 1024 * 1024
const FALLBACK_LIMITS = {
  statement:     25 * MB,
  receipt:       25 * MB,
  invoice:       15 * MB,
  purchaseOrder: 15 * MB,
  invoiceQr:     25 * MB,
  invoiceXml:     2 * MB,
  pdfDecrypt:    40 * MB,
}

let UPLOAD_LIMITS = FALLBACK_LIMITS
try {
  const config = require('../config')
  if (config?.UPLOAD_LIMITS) UPLOAD_LIMITS = { ...FALLBACK_LIMITS, ...config.UPLOAD_LIMITS }
} catch { /* sin config.js: se usan los locales de arriba */ }

/**
 * Por qué cada límite es el que es (antes divergían sin motivo escrito):
 *
 *   statement / receipt / invoiceQr — 25 MB. Un estado de cuenta de tarjeta con
 *     un año de movimientos escaneado a 300 dpi ronda los 15-20 MB; /invoice-qr
 *     además rasteriza el PDF para buscar el QR, así que comparte el techo.
 *   invoice / purchaseOrder — 15 MB. Son facturas y órdenes de compra de pocas
 *     páginas; /purchase-orders además manda el PDF a Claude vision, donde el
 *     límite duro de la petición son 32 MB en base64 (≈24 MB binarios) y cada
 *     megabyte se paga en tokens.
 *   invoiceXml — 2 MB. Un e-CF es XML firmado de unos pocos KB; 2 MB ya es dos
 *     órdenes de magnitud de holgura y corta de raíz el XML-bomb por tamaño.
 */

// ── Directorio temporal privado ──────────────────────────────────────────────

let _uploadDir = null

/** Subdirectorio 0700 propio del proceso dentro de os.tmpdir(). */
function uploadTmpDir() {
  if (_uploadDir && fs.existsSync(_uploadDir)) return _uploadDir
  _uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'estados-uploads-'))
  try { fs.chmodSync(_uploadDir, 0o700) } catch { /* mkdtemp ya crea 0700 en POSIX */ }
  return _uploadDir
}

// ── Fábrica de multer ────────────────────────────────────────────────────────

/**
 * Genera el multer de una ruta con los límites COMPLETOS y un fileFilter que
 * lanza con `err.status = 415`.
 *
 * @param {object}   opts
 * @param {string[]} opts.exts          extensiones aceptadas, sin punto
 * @param {number}   opts.maxBytes      techo de `limits.fileSize`
 * @param {boolean} [opts.memory=false] true → memoryStorage (el llamador usa
 *                                      `req.file.buffer` y no hay temporal que
 *                                      limpiar); false → disco en el dir 0700
 * @param {number}  [opts.maxFields=12] número máximo de campos de texto
 * @param {number}  [opts.maxFieldBytes=64*1024] tamaño máximo de cada campo
 */
function makeUpload({ exts, maxBytes, memory = false, maxFields = 12, maxFieldBytes = 64 * 1024 }) {
  const allowed = exts.map(e => String(e).toLowerCase())

  const storage = memory
    ? multer.memoryStorage()
    : multer.diskStorage({
        destination: (_req, _file, cb) => {
          try { cb(null, uploadTmpDir()) } catch (e) { cb(e) }
        },
        // El nombre en disco NUNCA se deriva de originalname (texto del
        // cliente): bytes aleatorios + la extensión ya validada por fileFilter.
        filename: (_req, file, cb) => {
          const ext = extensionOf(file.originalname)
          const safeExt = allowed.includes(ext) ? ext : 'bin'
          cb(null, `${crypto.randomBytes(16).toString('hex')}.${safeExt}`)
        },
      })

  return multer({
    storage,
    limits: {
      fileSize:      maxBytes,
      files:         1,              // una subida es un archivo, no diez mil
      fields:        maxFields,      // campos de texto (layout_text, dryRun, …)
      parts:         maxFields + 1,  // campos + el archivo
      fieldNameSize: 100,
      fieldSize:     maxFieldBytes,
      headerPairs:   64,
    },
    fileFilter(_req, file, cb) {
      const ext = extensionOf(file.originalname)
      if (allowed.includes(ext)) return cb(null, true)
      cb(httpError(
        415,
        `Unsupported file type: .${ext || '(none)'}. Allowed: ${allowed.join(', ')}`,
        { code: 'UNSUPPORTED_FILE_TYPE' },
      ))
    },
  })
}

// ── Limpieza automática ──────────────────────────────────────────────────────

function removeFile(p) {
  if (!p) return
  try { fs.rmSync(p, { force: true }) } catch { /* ya no existe, o carrera con otro handler */ }
}

/**
 * Middleware que borra los temporales de esta petición cuando la respuesta
 * termina — pase lo que pase en medio.
 *
 * Se monta INMEDIATAMENTE DESPUÉS de `upload.single('file')`, para que `req.file`
 * ya exista. Si multer falla antes (límite excedido, tipo no soportado), el
 * propio multer borra lo que hubiera escrito.
 *
 * 'finish' cubre la respuesta enviada; 'close' cubre el cliente que corta la
 * conexión a mitad. El guard `done` evita el doble borrado.
 */
function autoCleanup(req, res, next) {
  const paths = []
  if (req.file?.path) paths.push(req.file.path)
  if (Array.isArray(req.files)) for (const f of req.files) if (f?.path) paths.push(f.path)

  if (paths.length) {
    let done = false
    const cleanup = () => {
      if (done) return
      done = true
      for (const p of paths) removeFile(p)
    }
    res.on('finish', cleanup)
    res.on('close',  cleanup)
  }
  next()
}

// ── Guarda de archivo obligatorio ────────────────────────────────────────────

/**
 * Un único texto para "falta el archivo" (antes había dos: 'No file uploaded'
 * y 'No file uploaded. Send multipart/form-data with field "file".').
 */
function requireFile(field = 'file') {
  const err = () => httpError(
    400,
    `No file uploaded. Send multipart/form-data with field "${field}".`,
    { code: 'FILE_REQUIRED' },
  )
  return (req, _res, next) => (req.file ? next() : next(err()))
}

module.exports = {
  UPLOAD_LIMITS,
  makeUpload,
  autoCleanup,
  requireFile,
  uploadTmpDir,
  removeFile,
}
