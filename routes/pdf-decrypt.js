'use strict'
/**
 * routes/pdf-decrypt.js
 *
 * POST /pdf-decrypt
 *   Recibe un PDF, prueba el llavero de claves (`PDF_PASSWORDS` + `PDF_PWD`) y
 *   lo devuelve SIN clave. Es la pieza que le faltaba al camino de facturas/OC:
 *   un estado de NCF de Scotiabank llegaba cifrado, la extracción no leía nada
 *   y la fila quedaba en revisión manual sin decir por qué.
 *
 * Body: multipart/form-data, field "file" (PDF)
 *
 * ── Semántica de estado ──────────────────────────────────────────────────────
 * 200 + application/pdf  → el archivo, descifrado. Cabeceras:
 *                          `x-pdf-encrypted: true|false` y, si se descifró,
 *                          `x-pdf-key-index` (posición en el llavero, NUNCA la clave).
 *                          Un PDF que no estaba cifrado vuelve igual, byte a byte.
 * 422 PDF_PASSWORD_UNKNOWN → está cifrado y ninguna clave del llavero lo abre.
 * 422 NOT_A_PDF            → no empieza con %PDF.
 */

const { Router } = require('express')
const { decryptWithKeyring, keyring } = require('../parsers/utils/pdf-keyring')

const { UPLOAD_LIMITS, makeUpload, requireFile } = require('./_upload')
const { httpError, serverError } = require('./_http')

const router = Router()

const upload = makeUpload({ exts: ['pdf'], maxBytes: UPLOAD_LIMITS.pdfDecrypt, memory: true })

router.post('/', upload.single('file'), requireFile('file'), (req, res) => {
  const buf = req.file.buffer

  if (!buf.subarray(0, 1024).includes('%PDF')) {
    throw httpError(422, 'El archivo no es un PDF', { code: 'NOT_A_PDF' })
  }

  let out
  try {
    out = decryptWithKeyring(buf)
  } catch (e) {
    if (e && e.code === 'PDF_DECRYPT_TIMEOUT') throw httpError(422, 'El PDF tardó demasiado en descifrarse', { code: 'PDF_DECRYPT_TIMEOUT' })
    throw serverError(`pdf-decrypt failed: ${e.message}`, e)
  }

  if (out.encrypted && out.data === null) {
    return res.status(422).json({
      matched: false,
      code:    'PDF_PASSWORD_UNKNOWN',
      reason:  'PDF protegido: ninguna clave del llavero lo abre',
      tried:   keyring().length,
    })
  }

  res.set('content-type', 'application/pdf')
  res.set('x-pdf-encrypted', String(out.encrypted))
  if (out.encrypted && out.keyIndex !== null) res.set('x-pdf-key-index', String(out.keyIndex))
  res.send(out.data)
})

module.exports = router
