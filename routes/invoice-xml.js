'use strict'
/**
 * routes/invoice-xml.js
 *
 * POST /invoice-xml
 *   Parses a Dominican e-CF (Comprobante Fiscal Electrónico) XML attachment
 *   deterministically — no OCR/AI needed. Any vendor sending e-CF already
 *   gives RNC, NCF, amounts, and line items as structured, signed data.
 *
 *   This is the fast path for the invoice-extraction pipeline: if an email
 *   or Slack message includes an .xml e-CF alongside the PDF, parse the XML
 *   here instead of running the PDF through Claude vision.
 *
 * Body: multipart/form-data, field "file" (the .xml)
 *
 * ── Semántica de estado ──────────────────────────────────────────────────────
 * "No es un e-CF" es un RESULTADO VÁLIDO de clasificación → 200 con
 * `matched: false`. Antes daba 422 mientras /invoice-qr daba 200 para el mismo
 * caso, y ambas se documentan como rutas alternativas del MISMO flujo: un
 * cliente que orquestara el fallback necesitaba dos ramas distintas.
 * Sólo "es un e-CF pero le faltan campos obligatorios" (reconocido pero roto)
 * sigue siendo 422.
 */

const { Router } = require('express')
const ecfXml     = require('../parsers/ecf-xml')

const { UPLOAD_LIMITS, makeUpload, requireFile } = require('./_upload')
const { serverError } = require('./_http')

const router = Router()

// memoria: el e-CF cabe de sobra en RAM y no hay temporal que limpiar.
const upload = makeUpload({ exts: ['xml'], maxBytes: UPLOAD_LIMITS.invoiceXml, memory: true })

router.post('/', upload.single('file'), requireFile('file'), (req, res) => {
  const content = req.file.buffer.toString('utf8')

  let isEcf
  try {
    isEcf = ecfXml.detect(content)
  } catch (e) {
    throw serverError(`ecfXml.detect failed: ${e.message}`, e)
  }

  if (!isEcf) {
    return res.json({
      matched: false,
      code:    'NOT_AN_ECF_XML',
      reason:  'Not a recognized e-CF XML',
      invoice: null,
    })
  }

  let data
  try {
    data = ecfXml.parse(content)
  } catch (e) {
    // Reconocido como e-CF pero el parseo revienta → 422, sin filtrar la traza.
    console.error('[invoice-xml] e-CF parse threw:', e)
    return res.status(422).json({
      matched: false,
      code:    'ECF_PARSE_FAILED',
      reason:  'e-CF XML matched but could not be parsed',
      invoice: null,
    })
  }

  if (!data) {
    return res.status(422).json({
      matched: false,
      code:    'ECF_INCOMPLETE',
      reason:  'e-CF XML matched but required fields (RNC/NCF/monto) missing',
      invoice: null,
    })
  }

  const payload = { matched: true, source: 'ecf-xml', invoice: data }
  if (data.warnings?.length) payload.warnings = data.warnings
  if (data.verification)     payload.verification = data.verification
  res.json(payload)
})

module.exports = router
