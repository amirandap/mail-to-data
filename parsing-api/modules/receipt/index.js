'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const parsers = require('../../../parsers')
const { ParseApiError } = require('../../core/errors')

const manifest = {
  id: 'receipt', version: '1.0.0', outputSchema: 'receipt.v1',
  parsers: [{ id: 'receipt.pdf-v1', templateIds: ['receipt-pdf'], strategies: ['native-text'], priority: 90 }],
}

function createAdapter({ api = parsers } = {}) {
  return { async parse({ buffer, fileName, options = {} }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-parsing-receipt-'))
    try {
      const source = path.join(dir, 'source.pdf')
      fs.writeFileSync(source, buffer)
      api.decryptPdf(source, options.password)
      const kind = api.classifyFile(fileName, api.pdfToText(source))
      let parsed, canonicalName
      if (kind === 'pdf-receipt') {
        const result = api.appleReceipts.parseOne(source)
        if (result.error) throw new ParseApiError('Receipt extraction failed.', { code: 'RECEIPT_PARSE_FAILED' })
        parsed = result.parsed
        if (parsed) canonicalName = api.appleReceipts.canonicalReceiptName(parsed)
      } else if (kind === 'pdf-banreservas-recibo') {
        parsed = api.banreservasRecibo.parseRecibo(source)
        if (parsed) {
          const slug = (parsed.destinatario || 'transferencia').toLowerCase().normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50)
          canonicalName = `banreservas_recibo_${String(parsed.fecha || '').split('/').reverse().join('_')}_${slug}_${parsed.numeroRef || 'sin_ref'}.pdf`
        }
      } else if (kind === 'pdf-scotiabank-pago') {
        parsed = api.scotiabankPago.parseOne(source)
        if (parsed) canonicalName = api.scotiabankPago.canonicalName(parsed)
      } else {
        throw new ParseApiError('Document is not a supported receipt.', { code: 'NO_PARSER_MATCHED' })
      }
      if (!parsed) throw new ParseApiError('Receipt extraction failed.', { code: 'RECEIPT_PARSE_FAILED' })
      const warnings = Array.isArray(parsed.warnings) ? parsed.warnings : []
      return {
        status: warnings.length ? 'needs_review' : 'parsed', confidence: 0.95, needsReview: warnings.length > 0,
        data: { file_type: kind, canonical_name: canonicalName, parsed }, warnings,
        resolution: { module: 'receipt', parser: { id: 'receipt.pdf-v1', version: 'v1' }, template: { id: 'receipt-pdf', version: 'v1' } },
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  } }
}

function detect(file) { return /\.pdf$/i.test(file.originalname || '') ? 0.4 : 0 }

module.exports = { manifest, createAdapter, detect }
