'use strict'

const { WriteFencePostgresMembership } = require('../writeFencePostgresMembership')
const { normalizeMembership } = require('../writeFenceMembership')

// One durable reservation across all peers. No TTL takeover: a missing
// replacement or interrupted retirement needs explicit reconciliation.
class NotePeerRotation {
  constructor (db) {
    this.db = db
    this.membership = new WriteFencePostgresMembership(db)
  }

  async reserve (identity, readyPodUIDs, { signal, deadline, assertReady, containerID = null } = {}) {
    const check = () => {
      if (signal) signal.throwIfAborted()
      if (deadline !== undefined && Date.now() >= deadline) throw new Error('rotation attempt deadline exceeded')
      if (assertReady) assertReady()
    }
    check()
    const [member] = normalizeMembership([identity])
    return this.membership.locked(async transaction => {
      check()
      const [fence] = await this.db.query('SELECT phase, epoch FROM hackmd_write_fence WHERE id=1 FOR UPDATE', { transaction })
      if (fence.length !== 1 || fence[0].phase !== 'open') return false
      const [pending] = await this.db.query('SELECT 1 FROM hackmd_write_fence_release_journal WHERE NOT resumed LIMIT 1', { transaction })
      if (pending.length) return false
      const members = await this.membership.list(transaction)
      if (!members.some(row => row.podUID === member.podUID && row.processBootID === member.processBootID)) return false
      if (!members.some(row => row.podUID !== member.podUID && Array.isArray(readyPodUIDs) && readyPodUIDs.includes(row.podUID))) return false
      check()
      const [rows] = await this.db.query('INSERT INTO hackmd_realtime_peer_rotation (id,pod_uid,boot_id,epoch,container_id) VALUES (1,:podUID,:processBootID,:epoch,:containerID) ON CONFLICT DO NOTHING RETURNING id', { replacements: { ...member, epoch: fence[0].epoch, containerID }, transaction })
      // Publish a fence row version without changing its logical state.
      // A concurrent higher-isolation controller must not use a stale snapshot.
      if (rows.length === 1) await this.db.query('UPDATE hackmd_write_fence SET revision=revision WHERE id=1', { transaction })
      check()
      return rows.length === 1
    }, { deadline, signal, assertReady })
  }

  // Caller must independently prove replacement service readiness.
  // Same-Pod container restarts only. Different Pod UID requires operator
  // reconciliation; never infer identity from a slot name.
  async completeReadyReplacement (identity, containerStartedAt, { assertReady, deadline, containerID } = {}) {
    if (assertReady) assertReady()
    const [member] = normalizeMembership([identity])
    return this.membership.locked(async transaction => {
      const [fence] = await this.db.query('SELECT phase, epoch FROM hackmd_write_fence WHERE id=1 FOR SHARE', { transaction })
      if (fence.length !== 1 || fence[0].phase !== 'open') return false
      const [rows] = await this.db.query('SELECT pod_uid,boot_id,epoch,reserved_at,container_id FROM hackmd_realtime_peer_rotation WHERE id=1 FOR UPDATE', { transaction })
      const reserved = rows[0]
      if (!reserved || reserved.pod_uid !== member.podUID || reserved.boot_id === member.processBootID || String(reserved.epoch) !== String(fence[0].epoch)) return false
      // New reservations use container identity from the same Pod inventory.
      // Retain the timestamp guard for reservations created before migration.
      if (reserved.container_id !== null) {
        if (typeof containerID !== 'string' || !containerID || containerID === reserved.container_id) return false
      } else if (!Number.isFinite(containerStartedAt) || containerStartedAt <= new Date(reserved.reserved_at).getTime()) return false
      const members = await this.membership.list(transaction)
      if (!members.some(row => row.podUID === member.podUID && row.processBootID === member.processBootID)) return false
      const [retired] = await this.db.query('SELECT 1 FROM hackmd_write_fence_retired_boots WHERE pod_uid=:podUID AND boot_id=:oldBoot', { replacements: { podUID: member.podUID, oldBoot: reserved.boot_id }, transaction })
      if (retired.length !== 1) return false
      const [bound] = await this.db.query('SELECT 1 FROM hackmd_realtime_peer_certificates WHERE pod_uid=:podUID AND boot_id=:processBootID', { replacements: member, transaction })
      if (bound.length !== 1) return false
      if (assertReady) assertReady()
      await this.db.query('DELETE FROM hackmd_realtime_peer_rotation WHERE id=1', { transaction })
      if (assertReady) assertReady()
      return true
    }, { deadline, assertReady })
  }

  // Explicit operator evidence, never a liveness detector. The reservation
  // timestamp is compared as PostgreSQL text to preserve microsecond precision.
  async reconcile (evidence, owner, token) {
    const [old] = normalizeMembership([evidence])
    const [replacement] = normalizeMembership([evidence.replacement])
    if (evidence.ownerTerminated !== true || evidence.persistenceReviewed !== true ||
        evidence.replacementReady !== true || !Number.isSafeInteger(evidence.epoch) || evidence.epoch < 0 ||
        typeof evidence.reservedAt !== 'string' || !evidence.reservedAt ||
        replacement.processBootID === old.processBootID ||
        typeof owner !== 'string' || !owner || !Number.isSafeInteger(token) || token <= 0) throw new Error('exact rotation reconciliation evidence required')
    return this.membership.locked(async transaction => {
      const query = async (sql, replacements) => (await this.db.query(sql, { transaction, replacements }))[0]
      const lease = { owner, token }
      const leaseSQL = 'SELECT id FROM hackmd_write_fence_lease WHERE id=1 AND owner=:owner AND token=:token AND expires_at>clock_timestamp()'
      if ((await query(leaseSQL + ' FOR UPDATE', lease)).length !== 1) throw new Error('controller lease lost')
      const [fence] = await query('SELECT phase, epoch FROM hackmd_write_fence WHERE id=1 FOR UPDATE')
      if (!fence || fence.phase !== 'open' || Number(fence.epoch) !== evidence.epoch) throw new Error('rotation fence mismatch')
      const exact = { ...old, epoch: evidence.epoch, reservedAt: evidence.reservedAt }
      const [reserved] = await query('SELECT id FROM hackmd_realtime_peer_rotation WHERE id=1 AND pod_uid=:podUID AND boot_id=:processBootID AND epoch=:epoch AND reserved_at=CAST(:reservedAt AS timestamptz) FOR UPDATE', exact)
      if (!reserved) throw new Error('rotation reservation mismatch')
      if ((await query('SELECT 1 FROM hackmd_write_fence_release_journal WHERE NOT resumed LIMIT 1')).length) throw new Error('pending release requires reconciliation')
      const members = await this.membership.list(transaction)
      const matches = (row, identity) => row.podUID === identity.podUID && row.processBootID === identity.processBootID
      if (members.some(row => matches(row, old))) throw new Error('reserved boot still registered')
      if (!members.some(row => matches(row, replacement)) || !members.some(row => row.podUID !== replacement.podUID)) throw new Error('replacement and surviving peer required')
      const retiredSQL = 'SELECT 1 FROM hackmd_write_fence_retired_boots WHERE pod_uid=:podUID AND boot_id=:processBootID'
      if ((await query(retiredSQL, old)).length !== 1 || (await query(retiredSQL, replacement)).length) throw new Error('rotation retirement mismatch')
      if ((await query('SELECT 1 FROM hackmd_realtime_peer_certificates WHERE pod_uid=:podUID AND boot_id=:processBootID', replacement)).length !== 1) throw new Error('replacement certificate binding missing')
      const [authority] = await query("SELECT to_regclass('hackmd_realtime_note_authority') IS NOT NULL AS present")
      if (authority.present && (await query('SELECT 1 FROM hackmd_realtime_note_authority WHERE pod_uid=:podUID AND boot_id=:processBootID LIMIT 1', old)).length) throw new Error('reserved boot authority requires recovery')
      if ((await query('DELETE FROM hackmd_realtime_peer_rotation WHERE id=1 AND pod_uid=:podUID AND boot_id=:processBootID AND epoch=:epoch AND reserved_at=CAST(:reservedAt AS timestamptz) RETURNING id', exact)).length !== 1) throw new Error('rotation reservation mismatch')
      await query('UPDATE hackmd_write_fence SET revision=revision WHERE id=1')
      if ((await query(leaseSQL, lease)).length !== 1) throw new Error('controller lease lost')
      return { reconciled: true, ...old, epoch: evidence.epoch, replacement }
    })
  }
}

exports.NotePeerRotation = NotePeerRotation
