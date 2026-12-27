'use strict'

const { validateParseRequest, makeEnvelope } = require('./contract')
const { ParseApiError } = require('./errors')

class ParseRouter {
  constructor({ registry }) {
    if (!registry || typeof registry.getParser !== 'function' || typeof registry.listActiveParsers !== 'function') {
      throw new TypeError('ParseRouter requires a registry with getParser() and listActiveParsers().')
    }
    this.registry = registry
  }

  async parse({ file, request = {} }) {
    if (!file?.buffer || !Buffer.isBuffer(file.buffer) || !file.originalname) {
      throw new ParseApiError('A file upload is required.', { code: 'FILE_REQUIRED', status: 400 })
    }
    const options = validateParseRequest(request)
    const candidates = await this._selectCandidates(options, file)
    const failures = []

    for (const candidate of candidates) {
      try {
        const result = await candidate.execute({ file, request: options, parser: candidate })
        return makeEnvelope({ module: candidate.module, parser: candidate.id, template: candidate.template || null, result })
      } catch (error) {
        // A forced parser is an explicit request: preserve its useful error.
        if (options.parser !== 'auto' || options.template !== 'auto' || ['PDF_PASSWORD', 'PDF_DECRYPT_TIMEOUT', 'RECEIPT_PARSE_FAILED'].includes(error.code)) throw error
        failures.push({ parser: candidate.id, code: error.code || 'PARSER_REJECTED' })
      }
    }
    throw new ParseApiError('No parser could parse this file.', {
      code: 'NO_PARSER_MATCHED', status: 422, details: { attempted: failures },
    })
  }

  async _selectCandidates(options, file) {
    if (options.parser !== 'auto') {
      const parser = await this.registry.getParser(options.parser, { template: options.template })
      if (!parser || !parser.active) throw new ParseApiError(`Unknown or disabled parser: ${options.parser}.`, { code: 'PARSER_NOT_FOUND', status: 404 })
      if (options.module !== 'auto' && parser.module !== options.module) {
        throw new ParseApiError('Forced parser does not belong to the requested module.', { code: 'PARSER_MODULE_MISMATCH', status: 400 })
      }
      if (options.template !== 'auto' && parser.template !== options.template && !parser.templateIds?.includes(options.template) && !parser.acceptsAnyTemplate) {
        throw new ParseApiError('Forced parser does not use the requested template.', { code: 'PARSER_TEMPLATE_MISMATCH', status: 400 })
      }
      if (options.strategy !== 'auto' && !parser.strategies.includes(options.strategy)) {
        throw new ParseApiError('Forced parser does not support the requested strategy.', { code: 'PARSER_STRATEGY_MISMATCH', status: 400 })
      }
      return [parser]
    }

    if (typeof this.registry.assertKnownModule === 'function') await this.registry.assertKnownModule(options.module)

    const candidates = await this.registry.listActiveParsers(options)
    if (options.template !== 'auto' && candidates.length === 0) {
      throw new ParseApiError(`Unknown or disabled template: ${options.template}.`, { code: 'TEMPLATE_NOT_FOUND', status: 404 })
    }
    const scored = []
    for (const candidate of candidates) {
      let confidence = 0
      try { confidence = candidate.detect ? await candidate.detect({ file, request: options, parser: candidate }) : 0 } catch (error) {
        if (['PDF_PASSWORD', 'PDF_DECRYPT_TIMEOUT'].includes(error.code)) throw error
        confidence = 0
      }
      if (confidence === true) confidence = 1
      if (Number.isFinite(confidence) && confidence > 0) scored.push({ candidate, confidence })
    }
    return scored
      .sort((a, b) => b.confidence - a.confidence || b.candidate.priority - a.candidate.priority)
      .map(({ candidate }) => candidate)
  }
}

module.exports = { ParseRouter }
