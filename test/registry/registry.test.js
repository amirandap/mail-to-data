'use strict'

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { Registry, parseJsonColumns } = require('../../registry')
const { registryDbConfig, registryConfigured } = require('../../registry/config')
const { migrationFiles, splitStatements } = require('../../registry/migrate')

function readMigration(name) {
  return fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', 'registry', name), 'utf8')
}

describe('registry configuration', () => {
  test('uses MariaDB defaults and is disabled without credentials', () => {
    const cfg = registryDbConfig({ REGISTRY_DB_HOST: 'db', REGISTRY_DB_USER: 'parser', REGISTRY_DB_PASSWORD: 'secret' })
    assert.equal(cfg.host, 'db')
    assert.equal(cfg.database, 'file_parsing_registry')
    assert.equal(cfg.port, 3306)
    assert.equal(registryConfigured({}), false)
    assert.equal(registryConfigured({ REGISTRY_DB_HOST: 'db', REGISTRY_DB_USER: 'parser' }), true)
  })
})

describe('registry migrations', () => {
  test('are ordered, split safely, and define the whole inventory model', () => {
    assert.deepEqual(migrationFiles().map(m => m.version), [1, 2, 3, 4, 5, 6, 7, 8, 9])
    assert.deepEqual(splitStatements("INSERT INTO x VALUES ('a;b'); -- comment;\nSELECT 1;"), [
      "INSERT INTO x VALUES ('a;b')",
      '-- comment;\nSELECT 1',
    ])
    const schema = readMigration('001_initial.sql')
    for (const table of [
      'registry_modules', 'registry_parsers', 'registry_templates',
      'registry_template_versions', 'registry_parser_template_bindings',
      'registry_detection_rules', 'registry_releases', 'registry_release_items',
      'registry_parse_runs', 'registry_template_feedback', 'registry_audit_events',
    ]) assert.match(schema, new RegExp(`CREATE TABLE ${table}`))
    assert.match(schema, /ENGINE=InnoDB/)
    assert.match(schema, /DEFAULT CHARSET=utf8mb4/)
    assert.match(readMigration('002_seed_catalog.sql'), /INSERT IGNORE INTO registry_modules/)
  })
})

describe('Registry runtime reader', () => {
  test('only requests candidates from a published release and uses bound templates', async () => {
    const calls = []
    const pool = {
      async execute(sql, params = []) {
        calls.push({ sql, params })
        return [[{ parser_key: 'popular.statement-csv', parser_config: '{"format":"csv"}', template_definition: '{"delimiter":","}' }]]
      },
    }
    const registry = new Registry(pool)
    const candidates = await registry.findCandidates({ module: 'bank-statement', parser: 'auto', template: 'auto' })
    assert.equal(calls.length, 1)
    assert.match(calls[0].sql, /rel\.status = 'published'/)
    assert.match(calls[0].sql, /ri\.template_version_id IS NULL OR ri\.template_version_id = tv\.id/)
    assert.deepEqual(calls[0].params, ['bank-statement'])
    assert.deepEqual(candidates[0].parser_config, { format: 'csv' })
    assert.deepEqual(candidates[0].template_definition, { delimiter: ',' })
  })

  test('does not interpolate caller filters into SQL', async () => {
    const calls = []
    const pool = { async execute(sql, params) { calls.push({ sql, params }); return [[]] } }
    await new Registry(pool).findDetectionRules({ module: "bank-statement' OR 1=1 --", parser: 'auto' })
    assert.equal(calls[0].params[0], "bank-statement' OR 1=1 --")
    assert.ok(!calls[0].sql.includes("bank-statement' OR 1=1 --"))
  })

  test('keeps malformed historic JSON observable instead of crashing reads', () => {
    const row = parseJsonColumns({ parser_config: '{bad', match_json: '{"mime":"application/pdf"}' })
    assert.equal(row.parser_config, '{bad')
    assert.deepEqual(row.match_json, { mime: 'application/pdf' })
  })
})
