'use strict'
const { manifest } = require('./manifest')
const { createAdapter } = require('./adapter')
function detect(file) { return manifest.acceptedExtensions.includes(String(file?.originalname || '').split('.').pop().toLowerCase()) ? 0.2 : 0 }
module.exports = { manifest, createAdapter, detect }
