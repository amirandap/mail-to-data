'use strict'

const { registryDbConfig, registryConfigured } = require('./config')

/**
 * Capability registry backed by MariaDB.
 *
 * Runtime methods only read released records. Mutations live in `releases.js`
 * so a parser request cannot accidentally alter the inventory it is using.
 */
class Registry {
  constructor(pool) {
    if (!pool || typeof pool.execute !== 'function') {
      throw new TypeError('Registry needs a mysql2/promise pool')
    }
    this.pool = pool
  }

  async listModules() {
    const [rows] = await this.pool.execute(`
      SELECT module_key, display_name, description, output_schema_version
      FROM registry_modules
      WHERE enabled = 1
      ORDER BY module_key
    `)
    return rows
  }

  async getModule(moduleKey) {
    const [rows] = await this.pool.execute(`
      SELECT id, module_key, display_name, description, output_schema_version
      FROM registry_modules
      WHERE module_key = ? AND enabled = 1
      LIMIT 1
    `, [moduleKey])
    return rows[0] || null
  }

  /**
   * Return enabled parser/template candidates that are part of the published
   * release. The router owns scoring and execution; this method deliberately
   * makes no parsing decisions.
   */
  async findCandidates({ module = 'auto', parser = 'auto', template = 'auto' } = {}) {
    const filters = ['rel.status = \'published\'', 'm.enabled = 1', 'p.enabled = 1']
    const params = []

    if (module !== 'auto') { filters.push('m.module_key = ?'); params.push(module) }
    if (parser !== 'auto') { filters.push('p.parser_key = ?'); params.push(parser) }
    if (template !== 'auto') { filters.push('t.template_key = ?'); params.push(template) }

    const [rows] = await this.pool.execute(`
      SELECT DISTINCT
        m.module_key,
        m.output_schema_version,
        p.parser_key,
        p.parser_version,
        p.engine_key,
        p.handler_key,
        p.priority AS parser_priority,
        p.config_json AS parser_config,
        t.template_key,
        tv.version AS template_version,
        tv.definition_json AS template_definition,
        b.priority AS binding_priority
      FROM registry_releases rel
      JOIN registry_release_items ri ON ri.release_id = rel.id
      JOIN registry_modules m ON m.id = ri.module_id
      JOIN registry_parsers p ON p.id = ri.parser_id
      LEFT JOIN registry_parser_template_bindings b ON b.parser_id = p.id AND b.enabled = 1
      LEFT JOIN registry_template_versions tv ON tv.id = b.template_version_id AND tv.status = 'published'
      LEFT JOIN registry_templates t ON t.id = tv.template_id AND t.enabled = 1
      WHERE ${filters.join(' AND ')}
        AND (ri.template_version_id IS NULL OR ri.template_version_id = tv.id)
      ORDER BY p.priority DESC, b.priority DESC, p.parser_key, t.template_key
    `, params)
    return rows.map(parseJsonColumns)
  }

  async findDetectionRules({ module = 'auto', parser = 'auto' } = {}) {
    const filters = ['r.enabled = 1', 'rel.status = \'published\'']
    const params = []
    if (module !== 'auto') { filters.push('m.module_key = ?'); params.push(module) }
    if (parser !== 'auto') { filters.push('p.parser_key = ?'); params.push(parser) }

    const [rows] = await this.pool.execute(`
      SELECT r.rule_key, r.priority, r.weight, r.match_json,
             m.module_key, p.parser_key, t.template_key, tv.version AS template_version
      FROM registry_detection_rules r
      JOIN registry_releases rel ON rel.id = r.release_id
      LEFT JOIN registry_modules m ON m.id = r.module_id
      LEFT JOIN registry_parsers p ON p.id = r.parser_id
      LEFT JOIN registry_template_versions tv ON tv.id = r.template_version_id
      LEFT JOIN registry_templates t ON t.id = tv.template_id
      WHERE ${filters.join(' AND ')}
      ORDER BY r.priority DESC, r.weight DESC, r.rule_key
    `, params)
    return rows.map(parseJsonColumns)
  }
}

function parseJsonColumns(row) {
  const result = { ...row }
  for (const key of ['parser_config', 'template_definition', 'match_json']) {
    if (typeof result[key] === 'string') {
      try { result[key] = JSON.parse(result[key]) } catch { /* preserve malformed historic data for diagnostics */ }
    }
  }
  return result
}

function createRegistryFromEnv(env = process.env) {
  if (!registryConfigured(env)) return null
  // Lazy require keeps parser-only/test installs independent of a live DB.
  const mysql = require('mysql2/promise')
  return new Registry(mysql.createPool(registryDbConfig(env)))
}

module.exports = { Registry, createRegistryFromEnv, parseJsonColumns }
