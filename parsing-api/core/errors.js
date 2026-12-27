'use strict'

class ParseApiError extends Error {
  constructor(message, { code = 'PARSE_FAILED', status = 422, details } = {}) {
    super(message)
    this.name = 'ParseApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

module.exports = { ParseApiError }
