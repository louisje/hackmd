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

  async reserve (identity, readyPodUIDs) {
    const [member] = normalizeMembership([identity])
    return this.membership.locked(async transaction => {
      const [fence] = await this.db.query('SELECT phase, epoch FROM hackmd_write_fence WHERE id=1 FOR UPDATE', { transaction })
      if (fence.length !== 1 || fence[0].phase !== 'open') return false
      const [pending] = await this.db.query('SELECT 1 FROM hackmd_write_fence_release_journal WHERE NOT resumed LIMIT 1', { transaction })
      if (pending.length) return false
      const members = await this.membership.list(transaction)
      if (!members.some(row => row.podUID === member.podUID && row.processBootID === member.processBootID)) return false
      if (!members.some(row => row.podUID !== member.podUID && Array.isArray(readyPodUIDs) && readyPodUIDs.includes(row.podUID))) return false
      const [rows] = await this.db.query('INSERT INTO hackmd_realtime_peer_rotation (id,pod_uid,boot_id,epoch) VALUES (1,:podUID,:processBootID,:epoch) ON CONFLICT DO NOTHING RETURNING id', { replacements: { ...member, epoch: fence[0].epoch }, transaction })
      // Publish a fence row version without changing its logical state.
      // A concurrent higher-isolation controller must not use a stale snapshot.
      if (rows.length === 1) await this.db.query('UPDATE hackmd_write_fence SET revision=revision WHERE id=1', { transaction })
      return rows.length === 1
    })
  }

  // Caller must independently prove replacement service readiness.
  // Same-Pod container restarts only. Different Pod UID requires operator
  // reconciliation; never infer identity from a slot name.
  async completeReadyReplacement (identity, containerStartedAt) {
    const [member] = normalizeMembership([identity])
    return this.membership.locked(async transaction => {
      const [fence] = await this.db.query('SELECT phase, epoch FROM hackmd_write_fence WHERE id=1 FOR SHARE', { transaction })
      if (fence.length !== 1 || fence[0].phase !== 'open') return false
      const [rows] = await this.db.query('SELECT pod_uid,boot_id,epoch,reserved_at FROM hackmd_realtime_peer_rotation WHERE id=1 FOR UPDATE', { transaction })
      const reserved = rows[0]
      if (!reserved || reserved.pod_uid !== member.podUID || reserved.boot_id === member.processBootID || String(reserved.epoch) !== String(fence[0].epoch)) return false
      if (!Number.isFinite(containerStartedAt) || containerStartedAt <= new Date(reserved.reserved_at).getTime()) return false
      const members = await this.membership.list(transaction)
      if (!members.some(row => row.podUID === member.podUID && row.processBootID === member.processBootID)) return false
      const [retired] = await this.db.query('SELECT 1 FROM hackmd_write_fence_retired_boots WHERE pod_uid=:podUID AND boot_id=:oldBoot', { replacements: { podUID: member.podUID, oldBoot: reserved.boot_id }, transaction })
      if (retired.length !== 1) return false
      const [bound] = await this.db.query('SELECT 1 FROM hackmd_realtime_peer_certificates WHERE pod_uid=:podUID AND boot_id=:processBootID', { replacements: member, transaction })
      if (bound.length !== 1) return false
      await this.db.query('DELETE FROM hackmd_realtime_peer_rotation WHERE id=1', { transaction })
      return true
    })
  }
}

exports.NotePeerRotation = NotePeerRotation
