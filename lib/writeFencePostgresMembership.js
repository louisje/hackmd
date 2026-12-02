'use strict'

const { normalizeMembership, sameMembership } = require('./writeFenceMembership')

// All registry mutations serialize on a separate singleton row. Never hold
// the fence row while awaiting remote ACKs: writers need that row themselves.
class WriteFencePostgresMembership {
  constructor (db) {
    if (!db || db.getDialect() !== 'postgres') throw new TypeError('PostgreSQL required')
    this.db = db
    this.atomicCompleteCAS = true
  }

  async locked (operation, { deadline, signal, assertReady } = {}) {
    return this.db.transaction(async transaction => {
      if (signal) signal.throwIfAborted()
      if (deadline !== undefined) {
        const remaining = Math.floor(deadline - Date.now())
        if (remaining <= 0) throw new Error('membership lock deadline exceeded')
        await this.db.query("SELECT set_config('statement_timeout', :timeout, true), set_config('lock_timeout', :timeout, true)", { transaction, replacements: { timeout: String(remaining) } })
      }
      const [rows] = await this.db.query('SELECT id FROM hackmd_write_fence_membership_lock WHERE id=1 FOR UPDATE', { transaction })
      if (rows.length !== 1) throw new Error('membership lock missing')
      if (signal) signal.throwIfAborted()
      if (assertReady) assertReady()
      return operation(transaction)
    })
  }

  async list (transaction) {
    const [rows] = await this.db.query('SELECT pod_uid AS "podUID", boot_id AS "processBootID" FROM hackmd_write_fence_members', { transaction })
    return rows
  }

  async register (identity, { peerFingerprint } = {}) {
    const [member] = normalizeMembership([identity])
    if (peerFingerprint !== undefined && (typeof peerFingerprint !== 'string' || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(peerFingerprint))) throw new TypeError('invalid peer fingerprint')
    return this.locked(async transaction => {
      const [rows] = await this.db.query('SELECT phase FROM hackmd_write_fence WHERE id=1 FOR SHARE', { transaction })
      if (rows.length !== 1 || rows[0].phase !== 'open') throw new Error('membership registration requires open fence')
      const [retired] = await this.db.query('SELECT 1 FROM hackmd_write_fence_retired_boots WHERE pod_uid=:podUID AND boot_id=:processBootID', { replacements: member, transaction })
      if (retired.length) throw new Error('retired Pod boot cannot register')
      const currentBoots = await this.list(transaction)
      if (!currentBoots.some(row => row.podUID === member.podUID && row.processBootID === member.processBootID)) {
        const [pending] = await this.db.query('SELECT epoch FROM hackmd_write_fence_release_journal WHERE NOT resumed', { transaction })
        if (pending.length) throw new Error('membership admission requires completed release')
        await this.db.query('INSERT INTO hackmd_write_fence_members (pod_uid, boot_id) VALUES (:podUID, :processBootID) ON CONFLICT (pod_uid) DO NOTHING', { replacements: member, transaction })
        const current = await this.list(transaction)
        if (!current.some(row => row.podUID === member.podUID && row.processBootID === member.processBootID)) throw new Error('previous Pod boot requires reconciliation')
      }
      if (peerFingerprint !== undefined) {
        const replacements = { ...member, fingerprint: peerFingerprint }
        await this.db.query('INSERT INTO hackmd_realtime_peer_certificates (fingerprint,pod_uid,boot_id) VALUES (:fingerprint,:podUID,:processBootID) ON CONFLICT DO NOTHING', { replacements, transaction })
        const [bound] = await this.db.query('SELECT 1 FROM hackmd_realtime_peer_certificates WHERE fingerprint=:fingerprint AND pod_uid=:podUID AND boot_id=:processBootID', { replacements, transaction })
        if (bound.length !== 1) throw new Error('peer certificate already bound to another boot')
      }
    })
  }

  // Caller must independently authorize retirement of this exact boot.
  // DELETE waits for all admitted transactions holding the member SHARE lock.
  async retire (identity) {
    const [member] = normalizeMembership([identity])
    return this.locked(async transaction => {
      const [fence] = await this.db.query('SELECT phase FROM hackmd_write_fence WHERE id=1 FOR SHARE', { transaction })
      if (fence.length !== 1 || fence[0].phase !== 'open') throw new Error('membership retirement requires open fence')
      const [rows] = await this.db.query('DELETE FROM hackmd_write_fence_members WHERE pod_uid=:podUID AND boot_id=:processBootID RETURNING pod_uid', { replacements: member, transaction })
      if (rows.length === 1) {
        // The member DELETE has drained admitted writers. Release every exact
        // boot authority atomically with retirement, including unpooled Notes.
        const [schema] = await this.db.query("SELECT to_regclass('hackmd_realtime_note_authority') IS NOT NULL AS present", { transaction })
        if (schema[0].present) {
          const [owned] = await this.db.query('SELECT note_id, generation FROM hackmd_realtime_note_authority WHERE pod_uid=:podUID AND boot_id=:processBootID FOR UPDATE', { replacements: member, transaction })
          const { NoteAuthority } = require('./realtime/noteAuthority')
          const authority = new NoteAuthority(this.db, member)
          for (const row of owned) await authority.assertCheckpointed(row.note_id, String(row.generation), transaction)
          await this.db.query('UPDATE hackmd_realtime_note_authority SET pod_uid=NULL, boot_id=NULL WHERE pod_uid=:podUID AND boot_id=:processBootID', { replacements: member, transaction })
        }
        await this.db.query('INSERT INTO hackmd_write_fence_retired_boots (pod_uid, boot_id) VALUES (:podUID, :processBootID) ON CONFLICT DO NOTHING', { replacements: member, transaction })
      }
      return rows.length === 1
    })
  }

  // Explicit operator-authorized revocation, not a liveness detector.
  // Do not alter pending release targets or permit automatic replacement.
  async revoke (identity, owner, token, expectedEpoch) {
    const [member] = normalizeMembership([identity])
    if (typeof owner !== 'string' || !owner || !Number.isSafeInteger(token) || token <= 0) throw new TypeError('valid controller lease required')
    return this.locked(async transaction => {
      const [lease] = await this.db.query('SELECT id FROM hackmd_write_fence_lease WHERE id=1 AND owner=:owner AND token=:token AND expires_at>clock_timestamp() FOR UPDATE', { transaction, replacements: { owner, token } })
      if (lease.length !== 1) throw new Error('controller lease lost')
      const [fence] = await this.db.query('SELECT phase, epoch FROM hackmd_write_fence WHERE id=1 FOR SHARE', { transaction })
      if (fence.length !== 1 || fence[0].phase !== 'open') throw new Error('revocation requires open fence')
      if (expectedEpoch !== undefined && Number(fence[0].epoch) !== expectedEpoch) throw new Error('revocation epoch mismatch')
      const [rows] = await this.db.query('DELETE FROM hackmd_write_fence_members WHERE pod_uid=:podUID AND boot_id=:processBootID RETURNING pod_uid', { transaction, replacements: member })
      if (rows.length !== 1) throw new Error('revocation identity mismatch')
      await this.db.query('INSERT INTO hackmd_write_fence_retired_boots (pod_uid, boot_id) VALUES (:podUID, :processBootID) ON CONFLICT DO NOTHING', { transaction, replacements: member })
      const [live] = await this.db.query('SELECT id FROM hackmd_write_fence_lease WHERE id=1 AND owner=:owner AND token=:token AND expires_at>clock_timestamp()', { transaction, replacements: { owner, token } })
      if (live.length !== 1) throw new Error('controller lease lost')
      return member
    })
  }

  async withStableMembership (targets, operation) {
    return this.locked(async transaction => {
      if (!sameMembership(targets, await this.list(transaction))) throw new Error('registry membership mismatch')
      return operation()
    })
  }
}

exports.WriteFencePostgresMembership = WriteFencePostgresMembership
