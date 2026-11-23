'use strict'

// PostgreSQL-only adapter. Provision the singleton row with the accompanying
// SQL migration before constructing this adapter. Never auto-reset its epoch.
class WriteFencePostgresAdapter {
  constructor (sequelize) {
    if (!sequelize || typeof sequelize.query !== 'function' || sequelize.getDialect() !== 'postgres') {
      throw new TypeError('PostgreSQL Sequelize instance required')
    }
    this.sequelize = sequelize
  }

  async read () {
    const [rows] = await this.sequelize.query(
      'SELECT revision, epoch, phase, generation FROM hackmd_write_fence WHERE id = 1'
    )
    if (rows.length !== 1) throw new Error('write fence singleton row missing')
    const row = rows[0]
    return {
      revision: Number(row.revision),
      record: { epoch: Number(row.epoch), phase: row.phase, generation: row.generation }
    }
  }

  // Lock the lease row in the SAME statement as the fence CAS update.
  // This serializes controller transitions against lease takeover/expiry.
  async compareAndSwapWithLease (revision, next, owner, token) {
    if (typeof owner !== 'string' || !owner || !Number.isSafeInteger(token) || token <= 0) {
      throw new TypeError('valid controller lease identity required')
    }
    const [rows] = await this.sequelize.query(`
      WITH valid_lease AS MATERIALIZED (
        SELECT id FROM hackmd_write_fence_lease
        WHERE id = 1 AND owner = :owner AND token = :token
          AND expires_at > clock_timestamp()
        FOR UPDATE
      )
      UPDATE hackmd_write_fence AS fence
      SET revision = fence.revision + 1, epoch = :epoch,
          phase = :phase, generation = :generation
      FROM valid_lease
      WHERE fence.id = 1 AND fence.revision = :revision
        AND EXISTS (
          SELECT 1 FROM hackmd_write_fence_lease AS lease
          WHERE lease.id = valid_lease.id AND lease.owner = :owner
            AND lease.token = :token AND lease.expires_at > clock_timestamp()
        )
      RETURNING fence.revision`,
    { replacements: { revision, epoch: next.epoch, phase: next.phase, generation: next.generation, owner, token } })
    return rows.length === 1
  }

  // Legacy unguarded CAS for the isolated simulator. Do NOT grant this
  // operation to a production controller DB role.
  async compareAndSwap (revision, next) {
    const [rows] = await this.sequelize.query(
      `UPDATE hackmd_write_fence
       SET revision = revision + 1, epoch = :epoch, phase = :phase, generation = :generation
       WHERE id = 1 AND revision = :revision
       RETURNING revision`,
      { replacements: { revision, epoch: next.epoch, phase: next.phase, generation: next.generation } }
    )
    return rows.length === 1
  }
}

exports.WriteFencePostgresAdapter = WriteFencePostgresAdapter
