'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const { createOcrFallback, OcrFallbackError } = require('../ocr-fallback')

describe('OCR fallback client', () => {
  test('sends the explicit Node-to-worker contract', async () => {
    let received
    const fallback = createOcrFallback({
      baseUrl: 'http://worker:3003',
      fetchImpl: async (url, init) => {
        received = { url: String(url), init }
        return new Response(JSON.stringify({ status: 'analyzed', pages: [] }), { status: 200 })
      },
    })
    const result = await fallback({ buffer: Buffer.from('pdf'), fileName: 'scan.pdf', metadata: { issuer: 'prodel' } })
    assert.equal(received.url, 'http://worker:3003/analyze')
    assert.equal(received.init.method, 'POST')
    assert.equal(result.status, 'analyzed')
  })

  test('makes worker failures visible to the caller', async () => {
    const fallback = createOcrFallback({
      baseUrl: 'http://worker:3003',
      fetchImpl: async () => new Response(JSON.stringify({ detail: 'bad PDF' }), { status: 422 }),
    })
    await assert.rejects(
      fallback({ buffer: Buffer.from('pdf'), fileName: 'scan.pdf' }),
      error => error instanceof OcrFallbackError && error.code === 'OCR_WORKER_REJECTED' && error.status === 422,
    )
  })
})
