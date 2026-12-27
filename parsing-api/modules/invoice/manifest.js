'use strict'

const manifest = Object.freeze({
  id: 'invoice',
  version: '1.0.0',
  displayName: 'Invoice',
  acceptedExtensions: ['pdf'],
  outputSchema: 'invoice.v1',
  strategies: ['native-text', 'ocr'],
  parsers: [
    { id: 'invoice.utility-pdf-v1', templateIds: ['utility-pdf'], strategies: ['native-text', 'ocr'], priority: 100 },
  ],
})

module.exports = { manifest }
