'use strict'

const crypto = require('crypto')

const id = () => crypto.randomUUID()

/** Administrative write API. Never expose this object on the parsing routes. */
class ReleaseManager {
  constructor(pool, { actor = 'system' } = {}) {
    if (!pool || typeof pool.getConnection !== 'function') throw new TypeError('ReleaseManager needs a mysql2/promise pool')
    this.pool = pool
    this.actor = actor
  }

  async createDraft({ releaseKey, version, notes = null }) {
    const releaseId = id()
    await this.pool.execute(`
      INSERT INTO registry_releases (id, release_key, version, status, notes, created_by)
      VALUES (?, ?, ?, 'draft', ?, ?)
    `, [releaseId, releaseKey, version, notes, this.actor])
    await this.audit('release.created', 'release', releaseId, { releaseKey, version })
    return releaseId
  }

  async addItem({ releaseId, moduleId, parserId, templateVersionId = null }) {
    await this.pool.execute(`
      INSERT INTO registry_release_items (id, release_id, module_id, parser_id, template_version_id)
      VALUES (?, ?, ?, ?, ?)
    `, [id(), releaseId, moduleId, parserId, templateVersionId])
  }

  async publish(releaseId) {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const [releases] = await connection.execute(
        'SELECT id, status FROM registry_releases WHERE id = ? FOR UPDATE', [releaseId]
      )
      if (!releases[0]) throw new Error(`release '${releaseId}' does not exist`)
      if (releases[0].status !== 'draft') throw new Error(`release '${releaseId}' is not a draft`)
      const [items] = await connection.execute(
        'SELECT COUNT(*) AS count FROM registry_release_items WHERE release_id = ?', [releaseId]
      )
      if (!items[0].count) throw new Error(`release '${releaseId}' cannot be published without items`)

      await connection.execute("UPDATE registry_releases SET status = 'retired', retired_at = UTC_TIMESTAMP(6) WHERE status = 'published'")
      await connection.execute("UPDATE registry_releases SET status = 'published', published_at = UTC_TIMESTAMP(6) WHERE id = ?", [releaseId])
      await connection.execute(`
        INSERT INTO registry_audit_events (id, actor, event_type, entity_type, entity_id, payload_json)
        VALUES (?, ?, 'release.published', 'release', ?, ?)
      `, [id(), this.actor, releaseId, JSON.stringify({ releaseId })])
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async audit(eventType, entityType, entityId, payload = {}) {
    await this.pool.execute(`
      INSERT INTO registry_audit_events (id, actor, event_type, entity_type, entity_id, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [id(), this.actor, eventType, entityType, entityId, JSON.stringify(payload)])
  }
}

module.exports = { ReleaseManager }
