'use strict'

// PostgreSQL database clock is authoritative. The monotonically increasing
// token is never reset. Expiry permits a new controller, NOT writer admission.
class WriteFencePostgresLeaseAdapter {
  constructor (sequelize) {
    if (!sequelize || typeof sequelize.query !== 'function' || sequelize.getDialect() !== 'postgres') {
      throw new TypeError('PostgreSQL Sequelize instance required')
    }
    this.sequelize = sequelize
  }

  async acquire (owner, ttlMs) {
    const [rows] = await this.sequelize.query(`
      UPDATE hackmd_write_fence_lease
      SET owner = :owner, token = token + 1,
          expires_at = clock_timestamp() + (:ttlMs * interval '1 millisecond')
      WHERE id = 1 AND (owner IS NULL OR expires_at <= clock_timestamp())
      RETURNING token`, { replacements: { owner, ttlMs } })
    return rows.length === 1 ? Number(rows[0].token) : null
  }

  async authorize (peer) {
    if (!peer || typeof peer.owner !== 'string' || !peer.owner || !Number.isSafeInteger(peer.token) || peer.token <= 0) return false
    const [rows] = await this.sequelize.query(`
      SELECT token FROM hackmd_write_fence_lease
      WHERE id = 1 AND owner = :owner AND token = :token
        AND expires_at > clock_timestamp()`, { replacements: { owner: peer.owner, token: peer.token } })
    return rows.length === 1
  }

  async renew (owner, token, ttlMs) {
    const [rows] = await this.sequelize.query(`
      UPDATE hackmd_write_fence_lease
      SET expires_at = clock_timestamp() + (:ttlMs * interval '1 millisecond')
      WHERE id = 1 AND owner = :owner AND token = :token
        AND expires_at > clock_timestamp()
      RETURNING token`, { replacements: { owner, token, ttlMs } })
    return rows.length === 1
  }

  async release (owner, token) {
    const [rows] = await this.sequelize.query(`
      UPDATE hackmd_write_fence_lease
      SET owner = NULL, expires_at = NULL
      WHERE id = 1 AND owner = :owner AND token = :token
        AND expires_at > clock_timestamp()
      RETURNING token`, { replacements: { owner, token } })
    return rows.length === 1
  }
}

exports.WriteFencePostgresLeaseAdapter = WriteFencePostgresLeaseAdapter
