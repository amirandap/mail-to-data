'use strict'

const manifest = Object.freeze({
  id: 'purchase-order',
  version: '1.0.0',
  displayName: 'Purchase order',
  acceptedExtensions: ['pdf', 'png', 'jpg', 'jpeg'],
  outputSchema: 'purchase-order.v1',
  strategies: ['vision'],
  parsers: [{
    id: 'purchase-order.openai-responses-v1',
    templateIds: ['purchase-order.generic-v1'],
    strategies: ['vision'],
    priority: 100,
  }],
})

module.exports = { manifest }
