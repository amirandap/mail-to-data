'use strict'

const { ParseApiError } = require('./errors')

/**
 * Runtime-facing registry contract. A MariaDB implementation can provide the
 * same three methods; parsers remain executable code registered in Git.
 */
class InMemoryParserRegistry {
  constructor(entries = []) {
    this.entries = new Map()
    for (const entry of entries) this.register(entry)
  }

  register(entry) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.module !== 'string' || typeof entry.execute !== 'function') {
      throw new TypeError('A parser registry entry requires id, module, and execute().')
    }
    this.entries.set(entry.id, {
      active: true,
      priority: 0,
      strategies: ['native-text'],
      ...entry,
    })
    return this
  }

  async getParser(id) { return this.entries.get(id) || null }

  async listActiveParsers({ module = 'auto', template = 'auto', strategy = 'auto' } = {}) {
    return [...this.entries.values()]
      .filter(entry => entry.active)
      .filter(entry => module === 'auto' || entry.module === module)
      .filter(entry => template === 'auto' || entry.template === template || entry.templateIds?.includes(template))
      .filter(entry => strategy === 'auto' || entry.strategies.includes(strategy))
      .sort((a, b) => b.priority - a.priority)
  }

  async assertKnownModule(module) {
    if (module === 'auto') return
    if (![...this.entries.values()].some(entry => entry.module === module && entry.active)) {
      throw new ParseApiError(`Unknown or disabled module: ${module}.`, { code: 'MODULE_NOT_FOUND', status: 404 })
    }
  }
}

module.exports = { InMemoryParserRegistry }
