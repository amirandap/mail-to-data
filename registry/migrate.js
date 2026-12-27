'use strict'

const fs = require('fs')
const path = require('path')
const { registryDbConfig } = require('./config')

const DEFAULT_DIR = path.join(__dirname, '..', 'migrations', 'registry')

function migrationFiles(dir = DEFAULT_DIR) {
  return fs.readdirSync(dir)
    .filter(name => /^\d{3}_.+\.sql$/.test(name))
    .sort()
    .map(name => ({ name, version: Number.parseInt(name.slice(0, 3), 10), sql: fs.readFileSync(path.join(dir, name), 'utf8') }))
}

// Migration files are repository-controlled SQL. This splitter supports quoted
// strings/comments so JSON and routine text never turn into accidental steps.
function splitStatements(sql) {
  const out = []; let current = ''; let quote = null; let lineComment = false; let blockComment = false
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]; const next = sql[i + 1]
    if (lineComment) { if (ch === '\n') lineComment = false; current += ch; continue }
    if (blockComment) { current += ch; if (ch === '*' && next === '/') { current += next; i += 1; blockComment = false } continue }
    if (!quote && ch === '-' && next === '-') { lineComment = true; current += ch; continue }
    if (!quote && ch === '/' && next === '*') { blockComment = true; current += ch; continue }
    if (quote) {
      current += ch
      if (ch === '\\') { current += next || ''; i += 1 }
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; current += ch; continue }
    if (ch === ';') { if (current.trim()) out.push(current.trim()); current = ''; continue }
    current += ch
  }
  if (current.trim()) out.push(current.trim())
  return out
}

async function migrate(pool, { dir = DEFAULT_DIR, lockName = 'file-parsing-registry-migrations' } = {}) {
  const connection = await pool.getConnection()
  try {
    const [locks] = await connection.query('SELECT GET_LOCK(?, 30) AS locked', [lockName])
    if (!locks[0].locked) throw new Error('could not acquire registry migration lock')
    await connection.query(`
      CREATE TABLE IF NOT EXISTS registry_schema_migrations (
        version INT UNSIGNED NOT NULL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `)
    const [applied] = await connection.query('SELECT version FROM registry_schema_migrations')
    const already = new Set(applied.map(row => row.version))
    for (const migration of migrationFiles(dir)) {
      if (already.has(migration.version)) continue
      try {
        // MariaDB DDL performs an implicit commit, so wrapping a schema file in
        // beginTransaction() would only create a false sense of atomicity. Each
        // migration is instead idempotent and the ledger is written last.
        for (const statement of splitStatements(migration.sql)) await connection.query(statement)
        await connection.execute('INSERT INTO registry_schema_migrations (version, name) VALUES (?, ?)', [migration.version, migration.name])
      } catch (error) {
        error.message = `registry migration ${migration.name} failed: ${error.message}`
        throw error
      }
    }
  } finally {
    try { await connection.query('SELECT RELEASE_LOCK(?)', [lockName]) } finally { connection.release() }
  }
}

if (require.main === module) {
  const mysql = require('mysql2/promise')
  const pool = mysql.createPool(registryDbConfig())
  migrate(pool).then(() => pool.end()).catch(async error => { await pool.end(); console.error(error.message); process.exitCode = 1 })
}

module.exports = { DEFAULT_DIR, migrationFiles, splitStatements, migrate }
