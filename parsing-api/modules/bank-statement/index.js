'use strict'

const { manifest } = require('./manifest')
const { createAdapter } = require('./adapter')
const { detectCandidates } = require('./detector')

module.exports = { manifest, createAdapter, detectCandidates }
