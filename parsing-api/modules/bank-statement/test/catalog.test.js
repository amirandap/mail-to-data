'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { manifest } = require('../manifest')

const ROOT = path.join(__dirname, '..', '..', '..', '..')
const templateIds = fs.readdirSync(path.join(ROOT, 'templates'))
  .filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', name), 'utf8')).id)
const migrations = fs.readdirSync(path.join(ROOT, 'migrations', 'registry'))
  .filter(name => name.endsWith('.sql'))
  .map(name => fs.readFileSync(path.join(ROOT, 'migrations', 'registry', name), 'utf8'))
  .join('\n')

// El pipeline legacy resuelve cualquier plantilla de templates/, pero /v1/parse
// sólo ejecuta lo que está en el manifiesto Y sembrado en el registro. Una
// plantilla que falte en cualquiera de los dos queda invisible en silencio
// (NO_PARSER_MATCHED) — así se perdieron Scotiabank, BanReservas TC y BLH.
describe('bank-statement catalog', () => {
  test('every legacy template has a parser in the manifest', () => {
    const exposed = new Set(manifest.parsers.flatMap(parser => parser.templateIds))
    assert.deepEqual(templateIds.filter(id => !exposed.has(id)), [])
  })

  test('every manifest parser and template is seeded in the registry migrations', () => {
    for (const parser of manifest.parsers) {
      assert.ok(migrations.includes(`'${parser.id}'`), `parser sin sembrar: ${parser.id}`)
      for (const template of parser.templateIds) {
        assert.ok(migrations.includes(`'${template}'`), `template sin sembrar: ${template}`)
      }
    }
  })
})
