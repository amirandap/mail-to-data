'use strict'

const { ParseApiError } = require('./errors')

const AUTO = 'auto'
const STRATEGIES = new Set(['auto', 'native-text', 'structured', 'csv-xls', 'xml', 'qr', 'ocr', 'vision'])
const IDENTIFIER = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/

function optionalSelector(value, name) {
  if (value === undefined || value === null || value === '') return AUTO
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new ParseApiError(`"${name}" must be "auto" or a lowercase identifier.`, {
      code: 'INVALID_PARSE_OPTION', status: 400, details: { field: name },
    })
  }
  return value
}

function parseOptions(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ParseApiError('"options" must be an object.', { code: 'INVALID_PARSE_OPTION', status: 400 })
  }
  const allowOcrFallback = raw.allowOcrFallback === undefined ? true : raw.allowOcrFallback
  if (typeof allowOcrFallback !== 'boolean') {
    throw new ParseApiError('"options.allowOcrFallback" must be boolean.', { code: 'INVALID_PARSE_OPTION', status: 400 })
  }
  const includeRawText = raw.includeRawText === undefined ? false : raw.includeRawText
  if (typeof includeRawText !== 'boolean') {
    throw new ParseApiError('"options.includeRawText" must be boolean.', { code: 'INVALID_PARSE_OPTION', status: 400 })
  }
  const context = raw.context === undefined || raw.context === null ? '' : raw.context
  if (typeof context !== 'string' || Buffer.byteLength(context, 'utf8') > 128 * 1024) {
    throw new ParseApiError('"options.context" must be text up to 128 KB.', { code: 'INVALID_PARSE_OPTION', status: 400 })
  }
  const password = raw.password === undefined ? undefined : raw.password
  if (password !== undefined && (typeof password !== 'string' || password.length > 1024)) {
    throw new ParseApiError('"options.password" must be text up to 1024 characters.', { code: 'INVALID_PARSE_OPTION', status: 400 })
  }
  return { allowOcrFallback, includeRawText, context, ...(password === undefined ? {} : { password }) }
}

function validateParseRequest(input = {}) {
  const module = optionalSelector(input.module, 'module')
  const parser = optionalSelector(input.parser, 'parser')
  const template = optionalSelector(input.template, 'template')
  const strategy = input.strategy === undefined || input.strategy === null || input.strategy === '' ? AUTO : input.strategy
  if (typeof strategy !== 'string' || !STRATEGIES.has(strategy)) {
    throw new ParseApiError(`"strategy" must be one of: ${[...STRATEGIES].join(', ')}.`, {
      code: 'INVALID_PARSE_OPTION', status: 400, details: { field: 'strategy' },
    })
  }
  return { module, parser, template, strategy, options: parseOptions(input.options) }
}

function makeEnvelope({ module, parser, template = null, result = {} }) {
  const data = result.data === undefined ? { rows: result.rows || [], meta: result.meta || {} } : result.data
  return {
    module: result.resolution?.module || module,
    parser: result.resolution?.parser || parser,
    template: result.resolution?.template || template,
    status: result.status || 'parsed',
    confidence: Number.isFinite(result.confidence) ? result.confidence : null,
    needsReview: Boolean(result.needsReview || result.validation?.needsReview),
    data,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
  }
}

module.exports = { AUTO, STRATEGIES, validateParseRequest, makeEnvelope }
