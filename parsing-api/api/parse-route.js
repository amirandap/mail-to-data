'use strict'

const { Router } = require('express')
const multer = require('multer')
const rateLimit = require('express-rate-limit')
const { ParseApiError } = require('../core/errors')

function decodeOptions(body = {}) {
  if (body.options === undefined || typeof body.options === 'object') return body
  if (typeof body.options !== 'string') return body
  try { return { ...body, options: JSON.parse(body.options) } } catch {
    throw new ParseApiError('"options" must contain valid JSON.', { code: 'INVALID_PARSE_OPTION', status: 400 })
  }
}

function createParseRouter({ parseRouter, listModules = async () => [], maxBytes = 25 * 1024 * 1024 }) {
  if (!parseRouter || typeof parseRouter.parse !== 'function') throw new TypeError('createParseRouter requires parseRouter.parse().')
  const router = Router()
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1, fields: 12, parts: 14 } })
  // This is deliberately after multer: the module selector lives in multipart
  // fields. Only the OpenAI-backed module gets the costly-operation budget.
  const purchaseOrderLimiter = rateLimit({
    windowMs: 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
    skip: req => req.body?.module !== 'purchase-order' && req.body?.parser !== 'purchase-order.openai-responses-v1',
    message: { error: 'Too many purchase-order extraction requests, slow down.' },
  })

  router.get('/modules', async (_req, res) => {
    try { res.json({ modules: await listModules() }) } catch (error) {
      res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' })
    }
  })

  router.post('/', upload.single('file'), purchaseOrderLimiter, async (req, res) => {
    try {
      const result = await parseRouter.parse({ file: req.file, request: decodeOptions(req.body) })
      res.status(200).json(result)
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500
      if (status >= 500) console.error('[parse-route] request failed:', error)
      res.status(status).json({ error: status >= 500 ? 'Internal server error' : error.message, code: error.code || 'INTERNAL_ERROR', details: error.details })
    }
  })
  return router
}

module.exports = { createParseRouter, decodeOptions }
