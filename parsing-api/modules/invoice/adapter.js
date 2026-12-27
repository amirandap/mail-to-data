'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { parseBillPdf } = require('../../../parsers/bill-pdf')
const { manifest } = require('./manifest')

function invalidSelection(message) {
  const error = new Error(message)
  error.code = 'INVALID_SELECTION'
  error.status = 400
  return error
}

function createAdapter({ parsePdf = parseBillPdf, ocrFallback } = {}) {
  async function parse({ buffer, fileName, parser = 'auto', template = 'auto', options = {} } = {}) {
    if (!Buffer.isBuffer(buffer) || !fileName) throw invalidSelection('invoice parsing requires a file buffer and filename.')
    if (parser !== 'auto' && parser !== 'invoice.utility-pdf-v1') throw invalidSelection(`Unknown invoice parser: ${parser}`)
    if (template !== 'auto' && template !== 'utility-pdf') throw invalidSelection(`Unknown invoice template: ${template}`)
    if (path.extname(fileName).toLowerCase() !== '.pdf') throw invalidSelection('invoice parsing supports PDF files only.')

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-parsing-invoice-'))
    try {
      const source = path.join(tempDir, path.basename(fileName))
      fs.writeFileSync(source, buffer)
      const parsed = parsePdf(source)
      if (parsed.provider || !options.allowOcrFallback || !ocrFallback) return result(parsed)

      const ocr = await ocrFallback({ buffer, fileName, metadata: { module: 'invoice' }, includeRawText: options.includeRawText })
      return result(parsed, ocr)
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  }

  return { manifest, parse }
}

function result(parsed, ocr) {
  const warnings = []
  if (!parsed.provider) warnings.push('Invoice provider was not recognized.')
  if (ocr) warnings.push('OCR fallback completed; review extracted fields before use.')
  return {
    status: parsed.provider ? 'parsed' : 'needs_review',
    confidence: parsed.provider ? 0.95 : 0.3,
    needsReview: !parsed.provider,
    data: { provider: parsed.provider, dueDate: parsed.fecha_vencimiento, amount: parsed.monto_factura, balance: parsed.balance, ocr: ocr || null },
    warnings,
    resolution: {
      module: manifest.id,
      parser: { id: 'invoice.utility-pdf-v1', version: manifest.version },
      template: { id: 'utility-pdf', version: 'v1' },
      strategy: ocr ? 'ocr' : 'native-text',
    },
  }
}

module.exports = { createAdapter }
