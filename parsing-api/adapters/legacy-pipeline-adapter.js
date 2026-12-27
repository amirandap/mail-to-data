'use strict'

/**
 * Bridges the current root pipeline until each format has a native module.
 * The adapter deliberately has no registry knowledge: the registry decides
 * when it is eligible and this adapter only executes the chosen template.
 */
function createLegacyPipelineAdapter({ runPipeline }) {
  if (typeof runPipeline !== 'function') throw new TypeError('runPipeline must be a function.')
  return async ({ file, parser }) => {
    const legacy = await runPipeline({ buffer: file.buffer, fileName: file.originalname, templateId: parser.legacyTemplateId || parser.template })
    return {
      confidence: 1,
      data: {
        rows: legacy.rows || [],
        meta: legacy.meta || {},
        legacyTemplate: legacy.template ? { id: legacy.template.id, name: legacy.template.name } : null,
      },
      warnings: legacy.warnings || [],
    }
  }
}

module.exports = { createLegacyPipelineAdapter }
