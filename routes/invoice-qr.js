'use strict'
/**
 * routes/invoice-qr.js
 *
 * POST /invoice-qr
 *   Scans an invoice (PDF, or a JPEG/PNG photo or screenshot of one) for a
 *   DGII e-CF verification QR code, fetches DGII's own ConsultaTimbre
 *   record, and returns it. This is the most authoritative extraction path
 *   available — it's DGII's own confirmed record (including `estado`:
 *   whether they accepted the e-CF), not just what the file/vendor claims.
 *   Falls back gracefully (matched: false) when no QR is found or it
 *   doesn't point at DGII, so callers can fall back to /invoice-xml or vision.
 *
 * Body: multipart/form-data, field "file" (PDF, JPEG, or PNG)
 *
 * ── Semántica de estado ──────────────────────────────────────────────────────
 * "No reconocido" (no hay QR, o el QR no es de DGII) → 200 con `matched:false`,
 * igual que /invoice-xml. "Reconocido pero roto" (el archivo no se puede
 * rasterizar/escanear) → 422. Un fallo de DGII es 502: no es culpa del archivo
 * ni nuestra, es un tercero caído.
 */

const { Router } = require('express')
const { findQrInPdf, findQrInImage } = require('../parsers/utils/qr-scan')
const dgiiVerify = require('../parsers/dgii-verify')

const { UPLOAD_LIMITS, makeUpload, requireFile } = require('./_upload')

const router = Router()

const upload = makeUpload({
  exts: ['pdf', 'png', 'jpg', 'jpeg'],
  maxBytes: UPLOAD_LIMITS.invoiceQr,
  memory: true,
})

router.post('/', upload.single('file'), requireFile('file'), async (req, res) => {
  const mimetype = req.file.mimetype || ''
  const isPdf    = /pdf/i.test(mimetype) || /\.pdf$/i.test(req.file.originalname || '')

  let qrPayload
  try {
    qrPayload = isPdf
      ? await findQrInPdf(req.file.buffer)
      : findQrInImage(req.file.buffer, mimetype || (/\.png$/i.test(req.file.originalname || '') ? 'image/png' : 'image/jpeg'))
  } catch (e) {
    // El archivo llegó pero no se pudo rasterizar/escanear: reconocido pero roto.
    console.error('[invoice-qr] render/scan failed:', e)
    return res.status(422).json({
      matched: false,
      code:    'FILE_SCAN_FAILED',
      reason:  'Failed to render/scan the uploaded file',
      record:  null,
    })
  }

  if (!qrPayload) {
    return res.json({
      matched: false,
      code:    'NO_QR_FOUND',
      reason:  'No QR code found on the invoice',
      record:  null,
    })
  }
  if (!dgiiVerify.isDgiiVerifyUrl(qrPayload)) {
    return res.json({
      matched: false,
      code:    'QR_NOT_DGII',
      reason:  'QR found but does not point at DGII ConsultaTimbre',
      qr_url:  qrPayload,
      qrPayload,                      // alias — no romper clientes vivos
      record:  null,
    })
  }

  let record
  try {
    record = await dgiiVerify.fetchAndParse(qrPayload)
  } catch (e) {
    // Tercero caído: ni el archivo ni el servicio están mal.
    console.error('[invoice-qr] DGII lookup failed:', e.message)
    return res.status(502).json({
      matched: false,
      code:    'DGII_LOOKUP_FAILED',
      reason:  'DGII ConsultaTimbre lookup failed',
      qr_url:  qrPayload,
      qrPayload,                      // alias — no romper clientes vivos
      record:  null,
    })
  }

  const payload = {
    matched: true,
    source:  'dgii-qr',
    qr_url:  qrPayload,
    qrUrl:   qrPayload,               // alias camelCase — no romper clientes vivos
    record,
  }
  if (record?.warnings?.length) payload.warnings = record.warnings
  if (record?.verification)     payload.verification = record.verification
  res.json(payload)
})

module.exports = router
