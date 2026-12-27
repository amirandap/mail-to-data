'use strict'

/**
 * Configuration for the parsing capability registry.  The registry is optional
 * while the service is being migrated: callers can construct a Registry with a
 * test pool, while the production bootstrap can use `createRegistryFromEnv`.
 */
function registryDbConfig(env = process.env) {
  const value = (name, fallback = '') => {
    const raw = env[name]
    return raw === undefined || raw === null || raw === '' ? fallback : String(raw).trim()
  }
  const port = Number.parseInt(value('REGISTRY_DB_PORT', '3306'), 10)

  return {
    host: value('REGISTRY_DB_HOST'),
    port: Number.isFinite(port) ? port : 3306,
    user: value('REGISTRY_DB_USER'),
    password: value('REGISTRY_DB_PASSWORD'),
    database: value('REGISTRY_DB_NAME', 'file_parsing_registry'),
    connectionLimit: Math.max(1, Number.parseInt(value('REGISTRY_DB_CONNECTION_LIMIT', '10'), 10) || 10),
    charset: 'utf8mb4',
    timezone: 'Z',
  }
}

function registryConfigured(env = process.env) {
  const cfg = registryDbConfig(env)
  return Boolean(cfg.host && cfg.user && cfg.database)
}

module.exports = { registryDbConfig, registryConfigured }
