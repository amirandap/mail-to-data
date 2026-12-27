'use strict'

class OpenAiResponsesError extends Error {
  constructor(message, { code = 'OPENAI_EXTRACTION_FAILED', status = 502 } = {}) { super(message); this.code = code; this.status = status }
}

function createOpenAiResponsesExecutor({ apiKey = process.env.OPENAI_API_KEY, fetchImpl = globalThis.fetch, timeoutMs = Number(process.env.OPENAI_TIMEOUT_MS || 120000) } = {}) {
  return async ({ buffer, fileName, context = '', template }) => {
    if (!apiKey) throw new OpenAiResponsesError('OpenAI is not configured.', { code: 'OPENAI_UNAVAILABLE', status: 503 })
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const extension = String(fileName).split('.').pop().toLowerCase()
      const imageMime = ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' })[extension]
      const fileBlock = imageMime
        ? { type: 'input_image', image_url: `data:${imageMime};base64,${buffer.toString('base64')}` }
        : { type: 'input_file', filename: fileName, file_data: `data:application/pdf;base64,${buffer.toString('base64')}` }
      const response = await fetchImpl('https://api.openai.com/v1/responses', {
        method: 'POST', signal: controller.signal,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: template.model, reasoning: { effort: template.reasoningEffort || 'medium' }, instructions: template.systemPrompt,
          prompt_cache_key: template.promptCacheKey || 'file-parsing-purchase-order-v1',
          input: [{ role: 'user', content: [fileBlock, { type: 'input_text', text: context || 'Extract the purchase order.' }] }],
          text: { format: { type: 'json_schema', name: 'purchase_order', strict: true, schema: template.schema } },
        }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new OpenAiResponsesError('OpenAI rejected the document.', { code: 'OPENAI_REJECTED', status: 502 })
      const content = payload.output?.flatMap(item => item.content || []).find(item => item.type === 'output_text')?.text
      if (typeof content !== 'string') throw new OpenAiResponsesError('OpenAI returned no structured output.')
      return { data: JSON.parse(content) }
    } catch (error) {
      if (error instanceof OpenAiResponsesError) throw error
      throw new OpenAiResponsesError(error?.name === 'AbortError' ? 'OpenAI timed out.' : 'OpenAI is unavailable.', { code: error?.name === 'AbortError' ? 'OPENAI_TIMEOUT' : 'OPENAI_UNAVAILABLE', status: 503 })
    } finally { clearTimeout(timer) }
  }
}

module.exports = { createOpenAiResponsesExecutor, OpenAiResponsesError }
