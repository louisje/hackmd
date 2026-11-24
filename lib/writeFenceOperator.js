'use strict'

const { WriteFencePostgresMembership } = require('./writeFencePostgresMembership')
const { WriteFencePostgresLeaseAdapter } = require('./writeFencePostgresLeaseAdapter')
const { WriteFencePostgresAdapter } = require('./writeFencePostgresAdapter')
const { WriteFenceStore } = require('./writeFenceStore')
const { WriteFenceLease } = require('./writeFenceLease')
const { createWriteFenceControlRuntime } = require('./writeFenceControlRuntime')

async function revokeBoot ({ db, owner, evidence, ttlMs = 30000, intervalMs = 10000 }) {
  if (!evidence || evidence.ownerTerminated !== true || evidence.persistenceReviewed !== true ||
      typeof evidence.podUID !== 'string' || !evidence.podUID ||
      typeof evidence.processBootID !== 'string' || !evidence.processBootID ||
      !Number.isSafeInteger(evidence.epoch) || evidence.epoch < 0) throw new Error('exact boot termination and persistence review evidence required')
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= ttlMs) throw new Error('invalid heartbeat interval')
  const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
  const control = createWriteFenceControlRuntime(new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db)), store, owner, ttlMs, intervalMs)
  try {
    const record = await control.start()
    if (record.phase !== 'open' || record.epoch !== evidence.epoch) throw new Error('revocation fence mismatch')
    const { token } = control.status().lease
    const member = await new WriteFencePostgresMembership(db).revoke(evidence, owner, token, evidence.epoch)
    await control.close()
    return { ...member, epoch: evidence.epoch, revoked: true }
  } catch (err) {
    control.failClosed()
    throw err
  }
}

async function quarantineFence ({ db, owner, evidence, ttlMs = 30000, intervalMs = 10000 }) {
  if (!evidence || evidence.abandonCapture !== true ||
      !['draining', 'frozen', 'releasing'].includes(evidence.phase) ||
      typeof evidence.generation !== 'string' || !evidence.generation ||
      !Number.isSafeInteger(evidence.epoch) || evidence.epoch < 0) throw new Error('exact fence abandonment evidence required')
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= ttlMs) throw new Error('invalid heartbeat interval')
  const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
  const control = createWriteFenceControlRuntime(new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db)), store, owner, ttlMs, intervalMs)
  try {
    const record = await control.start()
    if (record.phase !== evidence.phase || record.epoch !== evidence.epoch || record.generation !== evidence.generation) throw new Error('quarantine fence mismatch')
    const result = await control.transition({ type: 'fail', epoch: record.epoch, generation: record.generation })
    await control.close()
    return result
  } catch (err) {
    control.failClosed()
    throw err
  }
}

// Offline-only recovery. Operator attestations are not automatic liveness proof.
async function coldRecover ({ db, owner, evidence, ttlMs = 30000, intervalMs = 10000 }) {
  const { sameMembership } = require('./writeFenceMembership')
  if (!evidence || evidence.allWritersStopped !== true || evidence.persistenceReviewed !== true ||
      evidence.abandonCapture !== true || typeof evidence.generation !== 'string' || !evidence.generation ||
      !Number.isSafeInteger(evidence.epoch) || evidence.epoch < 0 || !Number.isSafeInteger(evidence.epoch + 1) ||
      !Array.isArray(evidence.members)) throw new Error('exact offline recovery evidence required')
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= ttlMs) throw new Error('invalid heartbeat interval')
  const adapter = new WriteFencePostgresAdapter(db)
  const control = createWriteFenceControlRuntime(new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db)), new WriteFenceStore(adapter), owner, ttlMs, intervalMs)
  const registry = new WriteFencePostgresMembership(db)
  try {
    await control.start()
    const { token } = control.status().lease
    const result = await registry.locked(async transaction => {
      const query = async (sql, replacements) => (await db.query(sql, { transaction, replacements }))[0]
      const [lease] = await query('SELECT id FROM hackmd_write_fence_lease WHERE id=1 AND owner=:owner AND token=:token AND expires_at>clock_timestamp() FOR UPDATE', { owner, token })
      if (!lease) throw new Error('controller lease lost')
      const [record] = await query('SELECT revision, epoch, phase, generation FROM hackmd_write_fence WHERE id=1 FOR UPDATE')
      if (!record || record.phase !== 'failed' || Number(record.epoch) !== evidence.epoch || record.generation !== evidence.generation) throw new Error('cold recovery fence mismatch')
      const members = await registry.list(transaction)
      if (!(members.length === 0 && evidence.members.length === 0) && !sameMembership(members, evidence.members)) throw new Error('cold recovery membership mismatch')
      if ((await query('SELECT epoch FROM hackmd_write_fence_release_journal WHERE NOT resumed')).length) throw new Error('pending release requires separate reconciliation')
      await query('INSERT INTO hackmd_write_fence_retired_boots (pod_uid, boot_id) SELECT pod_uid, boot_id FROM hackmd_write_fence_members ON CONFLICT DO NOTHING')
      await query('DELETE FROM hackmd_write_fence_members')
      const next = { epoch: evidence.epoch + 1, phase: 'open', generation: null }
      if (!await adapter.compareAndSwapWithLease(Number(record.revision), next, owner, token, transaction)) throw new Error('cold recovery CAS conflict or lease lost')
      return { ...next, abandonedGeneration: evidence.generation, retired: members }
    })
    await control.close()
    return result
  } catch (err) {
    control.failClosed()
    throw err
  }
}

exports.coldRecover = coldRecover
exports.revokeBoot = revokeBoot
exports.quarantineFence = quarantineFence
