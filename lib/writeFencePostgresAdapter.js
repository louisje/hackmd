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
  async compareAndSwapWithLease (revision, next, owner, token, transaction) {
    if (typeof owner !== 'string' || !owner || !Number.isSafeInteger(token) || token <= 0) {
      throw new TypeError('valid controller lease identity required')
    }
    if (next.phase === 'frozen' && !transaction) {
      return this.sequelize.transaction(tx => this.compareAndSwapWithLease(revision, next, owner, token, tx))
    }
    if (next.phase === 'frozen') {
      // Serialize with controller takeover and all fenced writers before the
      // global journal scan. Local participant pools cannot see retired owners.
      await this.sequelize.query('SELECT id FROM hackmd_write_fence_lease WHERE id=1 FOR UPDATE', { transaction })
      await this.sequelize.query('SELECT id FROM hackmd_write_fence WHERE id=1 FOR UPDATE', { transaction })
      const [schema] = await this.sequelize.query("SELECT to_regclass('hackmd_realtime_operation_journal') IS NOT NULL AS journal, to_regclass('hackmd_realtime_operation_checkpoint') IS NOT NULL AS checkpoint", { transaction })
      if (schema[0].journal !== schema[0].checkpoint) throw new Error('durable OT schema incomplete')
      if (schema[0].journal) {
        const [pending] = await this.sequelize.query(`SELECT 1 FROM hackmd_realtime_operation_journal j
          LEFT JOIN hackmd_realtime_operation_checkpoint c ON c.note_id=j.note_id AND c.generation=j.generation
          WHERE j.applied_revision > COALESCE(c.revision,0) LIMIT 1`, { transaction })
        if (pending.length) throw new Error('global durable OT journal not checkpointed')
      }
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
    { transaction, replacements: { revision, epoch: next.epoch, phase: next.phase, generation: next.generation, owner, token } })
    if (rows.length === 1 && next.phase === 'frozen') {
      const [barrier] = await this.sequelize.query("SELECT to_regclass('hackmd_write_fence_drain_ready') IS NOT NULL AS present", { transaction })
      if (barrier[0].present) {
        const [missing] = await this.sequelize.query(`SELECT 1 FROM hackmd_write_fence_members m WHERE NOT EXISTS (
          SELECT 1 FROM hackmd_write_fence_drain_ready r WHERE r.epoch=:epoch AND r.generation=:generation AND r.pod_uid=m.pod_uid AND r.boot_id=m.boot_id) LIMIT 1`, { transaction, replacements: { epoch: next.epoch, generation: next.generation } })
        if (missing.length) throw new Error('global drain readiness incomplete')
        await this.sequelize.query('DELETE FROM hackmd_write_fence_drain_ready WHERE epoch < :epoch', { transaction, replacements: { epoch: next.epoch } })
      }
    }
    return rows.length === 1
  }

  async compareAndSwapComplete (revision, next, owner, token, targets, generation) {
    const { WriteFencePostgresMembership } = require('./writeFencePostgresMembership')
    const { sameMembership } = require('./writeFenceMembership')
    const registry = new WriteFencePostgresMembership(this.sequelize)
    return registry.locked(async transaction => {
      if (!sameMembership(targets, await registry.list(transaction))) throw new Error('complete membership mismatch')
      const changed = await this.compareAndSwapWithLease(revision, next, owner, token, transaction)
      if (changed) {
        await this.sequelize.query('INSERT INTO hackmd_write_fence_release_journal (epoch, generation, targets) VALUES (:epoch, :generation, CAST(:targets AS jsonb))', { transaction, replacements: { epoch: next.epoch, generation, targets: JSON.stringify(targets) } })
      }
      return changed
    })
  }

  async finishRelease (revision, record, owner, token, action) {
    const { WriteFencePostgresMembership } = require('./writeFencePostgresMembership')
    const { sameMembership } = require('./writeFenceMembership')
    const { validateResumedAcks } = require('./writeFenceResumedAck')
    const registry = new WriteFencePostgresMembership(this.sequelize)
    return registry.locked(async transaction => {
      const [rows] = await this.sequelize.query('SELECT generation, targets FROM hackmd_write_fence_release_journal WHERE epoch=:epoch AND NOT resumed FOR UPDATE', { transaction, replacements: { epoch: action.epoch } })
      if (rows.length !== 1 || rows[0].generation !== action.generation) throw new Error('resume journal evidence mismatch')
      const targets = rows[0].targets
      const current = await registry.list(transaction)
      const matches = (a, b) => a.podUID === b.podUID && a.processBootID === b.processBootID
      const remaining = targets.filter(target => current.some(member => matches(target, member)))
      const removed = targets.filter(target => !current.some(member => matches(target, member)))
      // Replacement/new boots require a separate admission reconciliation.
      if (!(remaining.length === 0 && current.length === 0) && !sameMembership(remaining, current)) throw new Error('resume journal evidence mismatch')
      for (const target of removed) {
        const [retired] = await this.sequelize.query('SELECT 1 FROM hackmd_write_fence_retired_boots WHERE pod_uid=:podUID AND boot_id=:processBootID', { transaction, replacements: target })
        if (retired.length !== 1) throw new Error('resume journal missing retirement evidence')
      }
      if (!(remaining.length === 0 && Array.isArray(action.acks) && action.acks.length === 0) && !validateResumedAcks(remaining, action.acks, action.generation, action.epoch)) throw new Error('resume journal evidence mismatch')
      if (!await this.compareAndSwapWithLease(revision, record, owner, token, transaction)) throw new Error('resume journal CAS conflict or controller lease lost')
      await this.sequelize.query('UPDATE hackmd_write_fence_release_journal SET resumed=true WHERE epoch=:epoch', { transaction, replacements: { epoch: action.epoch } })
      return record
    })
  }

  async pendingRelease () {
    const [rows] = await this.sequelize.query('SELECT epoch, generation, targets FROM hackmd_write_fence_release_journal WHERE NOT resumed ORDER BY epoch')
    return rows.map(row => ({ ...row, epoch: Number(row.epoch) }))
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
