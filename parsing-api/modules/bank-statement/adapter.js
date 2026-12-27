'use strict'

const { runPipeline } = require('../../../pipeline')
const { manifest, findParser, parserForTemplate } = require('./manifest')
const { detectCandidates } = require('./detector')
const { normalize } = require('./normalizer')
const { validate } = require('./validator')

function invalidSelection(message) {
  const error = new Error(message)
  error.code = 'INVALID_SELECTION'
  error.status = 400
  return error
}

function resolveTemplateId({ parser = 'auto', template = 'auto' } = {}) {
  const selectedParser = parser === 'auto' ? null : findParser(parser)
  if (parser !== 'auto' && !selectedParser) throw invalidSelection(`Unknown bank-statement parser: ${parser}`)
  if (template !== 'auto' && selectedParser && !selectedParser.templateIds.includes(template)) {
    throw invalidSelection(`Parser ${parser} is not compatible with template ${template}`)
  }
  if (template !== 'auto') return template
  if (selectedParser) {
    if (selectedParser.templateIds.length !== 1) throw invalidSelection(`Parser ${parser} requires an explicit template.`)
    return selectedParser.templateIds[0]
  }
  return undefined
}

/**
 * Adapter for the legacy, fully-tested pipeline. Dependency injection keeps
 * this boundary testable without PDF binaries, poppler, or a database.
 */
function createAdapter({ pipeline = runPipeline } = {}) {
  async function parse({ buffer, fileName, parser = 'auto', template = 'auto', strategy = 'auto', options = {} } = {}) {
    if (!Buffer.isBuffer(buffer)) throw invalidSelection('bank-statement parsing requires a file buffer.')
    if (!fileName) throw invalidSelection('bank-statement parsing requires a file name.')
    if (!['auto', 'native-text', 'structured'].includes(strategy)) throw invalidSelection(`Strategy ${strategy} is not supported by bank-statement.`)

    const templateId = resolveTemplateId({ parser, template })
    const legacy = await pipeline({ buffer, fileName, templateId, password: options.password })
    const resolvedParser = parser !== 'auto' ? findParser(parser) : parserForTemplate(legacy.template.id)
    const data = normalize(legacy)
    const validation = validate(data, legacy.rows)
    const detected = detectCandidates({ fileName, templateId: legacy.template.id })[0]

    return {
      status: validation.needsReview ? 'needs_review' : 'parsed',
      module: { id: manifest.id, version: manifest.version },
      resolution: {
        mode: templateId || parser !== 'auto' ? 'forced' : 'auto',
        parser: resolvedParser && { id: resolvedParser.id, version: '1.0.0' },
        template: { id: legacy.template.id, version: String(legacy.template.version || '1') },
        strategy: detected?.strategy || (strategy === 'auto' ? 'native-text' : strategy),
        confidence: detected?.score || (templateId ? 1 : 0.95),
      },
      data,
      validation,
    }
  }

  return { manifest, detectCandidates, parse }
}

module.exports = { createAdapter, resolveTemplateId }
