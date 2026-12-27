'use strict'

const { InMemoryParserRegistry } = require('./core/registry')
const { ParseRouter } = require('./core/parse-router')
const bankStatement = require('./modules/bank-statement')
const invoice = require('./modules/invoice')
const receipt = require('./modules/receipt')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { decryptPdf, pdfToTextLayout } = require('../parsers/utils/pdf-utils')
const purchaseOrder = require('./modules/purchase-order')
const { createRegistryFromEnv } = require('../registry')
const { MariaDbRouterRegistry } = require('../registry/router-adapter')
const { createOcrFallback } = require('../ocr-fallback')
const { createOpenAiResponsesExecutor } = require('./engines/openai-responses')

function extensionOf(fileName = '') {
  return (String(fileName).match(/\.([^.]+)$/)?.[1] || '').toLowerCase()
}

function createDefaultParseRouter({ registry, ocrFallback } = {}) {
  const fallback = ocrFallback || (process.env.OCR_WORKER_URL ? createOcrFallback() : null)
  const adapter = bankStatement.createAdapter({ ocrFallback: fallback })
  const invoiceAdapter = invoice.createAdapter({ ocrFallback: fallback })
  const receiptAdapter = receipt.createAdapter()
  const purchaseOrderAdapter = purchaseOrder.createAdapter({ execute: createOpenAiResponsesExecutor() })
  const entries = []
  const detectionCache = new WeakMap()

  for (const parser of bankStatement.manifest.parsers) {
    entries.push({
      ...parser,
      module: bankStatement.manifest.id,
      template: parser.templateIds.length === 1 ? parser.templateIds[0] : null,
      active: true,
      detect: ({ file, request, parser: selected }) => {
        if (request.template !== 'auto') return selected.template === request.template || selected.templateIds.includes(request.template) ? 1 : 0
        const candidates = bankCandidates(file, request, detectionCache)
        return candidates.find(item => item.parser?.id === parser.id && (!selected.template || item.template.id === selected.template))?.score || 0
      },
      execute: async ({ file, request, parser: selected }) => toRouterResult(await adapter.parse({
        buffer: file.buffer,
        fileName: file.originalname,
        parser: selected.id,
        template: request.template === 'auto' ? selected.template || bankCandidates(file, request, detectionCache).find(item => item.parser?.id === selected.id && selected.templateIds.includes(item.template.id))?.template.id || 'auto' : request.template,
        strategy: request.strategy,
        options: request.options,
      })),
    })
  }

  entries.push({
    id: 'bank-statement.auto-v1',
    module: bankStatement.manifest.id,
    template: null,
    strategies: bankStatement.manifest.strategies,
    priority: 1,
    active: true,
    detect: ({ file, request }) => bankCandidates(file, request, detectionCache)[0]?.score || 0,
    execute: async ({ file, request }) => toRouterResult(await adapter.parse({
      buffer: file.buffer,
      fileName: file.originalname,
      parser: 'auto',
      template: request.template,
      strategy: request.strategy,
        options: request.options,
    })),
  })

  for (const parser of invoice.manifest.parsers) {
    entries.push({
      ...parser,
      module: invoice.manifest.id,
      template: parser.templateIds.length === 1 ? parser.templateIds[0] : null,
      active: true,
      detect: ({ file }) => invoice.detect(file),
      execute: async ({ file, request, parser: selected }) => toRouterResult(await invoiceAdapter.parse({
        buffer: file.buffer,
        fileName: file.originalname,
        parser: selected.id,
        template: request.template === 'auto' ? selected.template || 'auto' : request.template,
        options: request.options,
      })),
    })
  }

  for (const parser of receipt.manifest.parsers) {
    entries.push({
      ...parser,
      module: receipt.manifest.id,
      template: parser.templateIds.length === 1 ? parser.templateIds[0] : null,
      active: true,
      detect: ({ file }) => receipt.detect(file),
      execute: async ({ file, request, parser: selected }) => toRouterResult(await receiptAdapter.parse({
        buffer: file.buffer,
        fileName: file.originalname,
        parser: selected.id,
        template: request.template === 'auto' ? selected.template || 'auto' : request.template,
        options: request.options,
      })),
    })
  }

  for (const parser of purchaseOrder.manifest.parsers) {
    entries.push({
      ...parser,
      module: purchaseOrder.manifest.id,
      template: parser.templateIds[0],
      acceptsAnyTemplate: true,
      active: true,
      // El parser de IA manda el documento a un tercero y cuesta dinero: sólo
      // corre si el caller lo pide (`module` aquí; `parser` no pasa por detect).
      detect: ({ file, request }) => (request.module === purchaseOrder.manifest.id ? purchaseOrder.detect(file) : 0),
      execute: async ({ file, request, parser: selected }) => toRouterResult(await purchaseOrderAdapter.parse({
        buffer: file.buffer,
        fileName: file.originalname,
        parser: selected.id,
        template: request.template === 'auto' ? selected.template : request.template,
        options: request.options,
        templateConfig: selected.templateDefinition,
      })),
    })
  }

  const activeRegistry = registry || (() => {
    const mariaRegistry = createRegistryFromEnv()
    if (mariaRegistry) return new MariaDbRouterRegistry({ registry: mariaRegistry, entries })
    if (process.env.NODE_ENV === 'test') return new InMemoryParserRegistry(entries)
    throw new Error('MariaDB registry is required. Set REGISTRY_DB_HOST, REGISTRY_DB_USER, and REGISTRY_DB_NAME.')
  })()

  return {
    parseRouter: new ParseRouter({ registry: activeRegistry }),
    listModules: async () => {
      if (typeof activeRegistry.listModules === 'function') return activeRegistry.listModules()
      return moduleInventory(entries)
    },
  }
}

function fileText(file) {
  return file.buffer.subarray(0, 32 * 1024).toString('utf8')
}

function moduleInventory(entries) {
  const modules = new Map()
  for (const entry of entries) {
    const current = modules.get(entry.module) || { id: entry.module, displayName: entry.module, parsers: [], templates: [] }
    current.parsers.push({ id: entry.id, strategies: entry.strategies })
    for (const id of entry.templateIds || (entry.template ? [entry.template] : [])) {
      if (!current.templates.some(template => template.id === id)) current.templates.push({ id })
    }
    modules.set(entry.module, current)
  }
  return [...modules.values()]
}

function toRouterResult(result) {
  return {
    status: result.status,
    confidence: result.resolution?.confidence,
    needsReview: result.needsReview ?? result.validation?.needsReview,
    data: result.data,
    warnings: result.warnings || result.validation?.warnings || [],
    resolution: result.resolution,
  }
}

module.exports = { createDefaultParseRouter, moduleInventory }

function bankCandidates(file, request, cache) {
  if (cache.has(request)) return cache.get(request)
  let layout = ''
  if (extensionOf(file.originalname) === 'pdf') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-detect-'))
    try {
      const source = path.join(dir, 'input.pdf')
      fs.writeFileSync(source, file.buffer)
      decryptPdf(source, request.options.password)
      layout = pdfToTextLayout(source)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }
  const candidates = bankStatement.detectCandidates({ fileName: file.originalname, content: fileText(file), layout })
  cache.set(request, candidates)
  return candidates
}
