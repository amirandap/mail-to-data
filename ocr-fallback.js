'use strict'

/**
 * Node-to-worker boundary.  Modules call this only after their deterministic
 * parser declines a scanned PDF/image; the worker never selects a module.
 */
class OcrFallbackError extends Error {
  constructor(message, { code = 'OCR_FALLBACK_FAILED', status = 502, details } = {}) {
    super(message)
    this.name = 'OcrFallbackError'
    this.code = code
    this.status = status
    this.details = details
  }
}

function createOcrFallback({ baseUrl = process.env.OCR_WORKER_URL, fetchImpl = globalThis.fetch, timeoutMs = Number(process.env.OCR_WORKER_TIMEOUT_MS || 125000) } = {}) {
  if (!baseUrl) throw new TypeError('OCR_WORKER_URL is required to enable OCR fallback.')
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.')

  return async function analyze({ buffer, fileName, engine = 'auto', metadata = {}, includeRawText = false } = {}) {
    if (!Buffer.isBuffer(buffer) || !fileName) throw new TypeError('OCR fallback requires a file buffer and filename.')
    const body = new FormData()
    body.set('file', new Blob([buffer]), fileName)
    body.set('engine', engine)
    body.set('metadata', JSON.stringify(metadata))
    body.set('include_raw_text', String(Boolean(includeRawText)))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(new URL('/analyze', baseUrl), { method: 'POST', body, signal: controller.signal })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new OcrFallbackError(payload.detail || 'OCR worker rejected the document.', { code: 'OCR_WORKER_REJECTED', status: response.status, details: payload })
      return payload
    } catch (error) {
      if (error instanceof OcrFallbackError) throw error
      const unavailable = error?.name === 'AbortError' ? 'OCR worker timed out.' : 'OCR worker is unavailable.'
      throw new OcrFallbackError(unavailable, { code: error?.name === 'AbortError' ? 'OCR_WORKER_TIMEOUT' : 'OCR_WORKER_UNAVAILABLE', details: { cause: error?.message } })
    } finally {
      clearTimeout(timer)
    }
  }
}

module.exports = { OcrFallbackError, createOcrFallback }
