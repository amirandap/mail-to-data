'use strict'

const { manifest } = require('./manifest')
const { createAdapter } = require('./adapter')

function detect(file) {
  return file?.originalname?.toLowerCase().endsWith('.pdf') ? 0.25 : 0
}

module.exports = { manifest, createAdapter, detect }
