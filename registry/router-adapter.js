'use strict'

const { ParseApiError } = require('../parsing-api/core/errors')

/**
 * Adapts the MariaDB release registry to the router's executable catalog.
 * MariaDB chooses enabled, released capabilities. Git-owned entries provide
 * the only executable handlers, so database data can never inject code.
 */
class MariaDbRouterRegistry {
  constructor({ registry, entries }) {
    this.registry = registry
    this.entries = new Map(entries.map(entry => [entry.id, entry]))
  }

  async getParser(parserId, options = {}) {
    const candidates = await this.listActiveParsers({ ...options, parser: parserId })
    const selected = candidates[0]
    if (!selected) return null
    if ((!options.template || options.template === 'auto') && selected.templateIds?.length > 1) {
      return { ...selected, template: candidates.length === 1 ? selected.template : null, templateIds: candidates.map(item => item.template).filter(Boolean) }
    }
    return selected
  }

  async listActiveParsers(options = {}) {
    const rows = await this.registry.findCandidates(options)
    return rows.map(row => this._entryFromRow(row)).filter(Boolean)
      .filter(entry => !options.strategy || options.strategy === 'auto' || entry.strategies.includes(options.strategy))
  }

  async assertKnownModule(module) {
    if (module === 'auto') return
    const record = await this.registry.getModule(module)
    if (!record) throw new ParseApiError(`Unknown or disabled module: ${module}.`, { code: 'MODULE_NOT_FOUND', status: 404 })
  }

  async listModules() {
    const rows = await this.registry.findCandidates()
    const modules = new Map()
    for (const row of rows) {
      const entry = this._entryFromRow(row)
      if (!entry) continue
      const module = modules.get(row.module_key) || { id: row.module_key, displayName: row.module_key, parsers: [], templates: [] }
      if (!module.parsers.some(parser => parser.id === entry.id)) module.parsers.push({ id: entry.id, strategies: entry.strategies })
      if (entry.template && !module.templates.some(template => template.id === entry.template)) module.templates.push({ id: entry.template })
      modules.set(row.module_key, module)
    }
    return [...modules.values()]
  }

  _entryFromRow(row) {
    const base = this.entries.get(row.parser_key)
    if (!base) return null
    if (row.template_key && base.template && base.template !== row.template_key && !base.acceptsAnyTemplate) return null
    return {
      ...base,
      active: true,
      priority: Number(row.parser_priority || 0) + Number(row.binding_priority || 0),
      template: row.template_key || base.template,
      templateDefinition: row.template_definition || null,
      version: row.parser_version,
    }
  }
}

module.exports = { MariaDbRouterRegistry }
