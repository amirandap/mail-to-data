'use strict'

const { detectTemplate, loadTemplates } = require('../../../pipeline')
const { manifest, parserForTemplate, findParser } = require('./manifest')

function extensionOf(fileName = '') {
  return (String(fileName).match(/\.([^.]+)$/)?.[1] || '').toLowerCase()
}

/**
 * Return candidates, rather than a single winner.  The core router can combine
 * these scores with registry state (enabled versions, tenant policy, priority)
 * without learning any bank-specific signatures.
 */
function detectCandidates({ fileName, content = '', layout = '', templateId, parserId } = {}) {
  const ext = extensionOf(fileName)
  if (!manifest.acceptedExtensions.includes(ext)) return []

  if (parserId && parserId !== 'auto') {
    const parser = findParser(parserId)
    if (!parser) return []
    return parser.templateIds.map(id => candidateFor(id, ext, 1, ['parser-forced'], parser))
  }

  if (templateId && templateId !== 'auto') {
    const template = loadTemplates().find(item => item.id === templateId)
    const parser = parserForTemplate(templateId)
    if (!template || !parser || !template.fileTypes.includes(ext)) return []
    return [candidateFor(templateId, ext, 1, ['template-forced'], parser)]
  }

  const template = detectTemplate(fileName, ext, content, layout)
  if (!template) return []
  const parser = parserForTemplate(template.id)
  if (!parser) return []
  return [candidateFor(template.id, ext, 0.95, [`template:${template.id}`], parser)]
}

function candidateFor(templateId, extension, score, evidence, parser = parserForTemplate(templateId)) {
  return {
    module: manifest.id,
    parser: parser && { id: parser.id, version: '1.0.0' },
    template: { id: templateId },
    strategy: extension === 'xls' || extension === 'xlsx' ? 'structured' : 'native-text',
    score,
    evidence,
  }
}

module.exports = { extensionOf, detectCandidates }
