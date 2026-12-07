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
      // Older databases may not yet have the authority migration. Preserve
      // generation tombstones; only offline recovery may clear all owners.
      const [authority] = await query("SELECT to_regclass('hackmd_realtime_note_authority') IS NOT NULL AS present")
      const [journal] = await query("SELECT to_regclass('hackmd_realtime_operation_journal') IS NOT NULL AS present")
      if (journal.present) {
        const [pending] = await query('SELECT EXISTS (SELECT 1 FROM hackmd_realtime_operation_journal j LEFT JOIN hackmd_realtime_operation_checkpoint c ON c.note_id=j.note_id AND c.generation=j.generation WHERE j.applied_revision > COALESCE(c.revision,0)) AS present')
        if (pending.present) throw new Error('cold recovery requires pending Note journal replay')
      }
      if (authority.present) await query('UPDATE hackmd_realtime_note_authority SET pod_uid=NULL, boot_id=NULL WHERE pod_uid IS NOT NULL')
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

async function reconcileRotation ({ db, owner, evidence, ttlMs = 30000, intervalMs = 10000 }) {
  if (!evidence || !Number.isSafeInteger(evidence.epoch) || evidence.epoch < 0) throw new Error('exact rotation reconciliation evidence required')
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= ttlMs) throw new Error('invalid heartbeat interval')
  const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
  const control = createWriteFenceControlRuntime(new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db)), store, owner, ttlMs, intervalMs)
  try {
    const record = await control.start()
    if (record.phase !== 'open' || record.epoch !== evidence.epoch) throw new Error('rotation fence mismatch')
    const { token } = control.status().lease
    const { NotePeerRotation } = require('./realtime/notePeerRotation')
    const result = await new NotePeerRotation(db).reconcile(evidence, owner, token)
    await control.close()
    return result
  } catch (err) {
    control.failClosed()
    throw err
  }
}

async function recoverNoteInternal ({ db, owner, evidence, ttlMs = 30000, intervalMs = 10000 }, rotation) {
  if (!evidence || evidence.ownerTerminated !== true || evidence.persistenceReviewed !== true ||
      !Number.isSafeInteger(evidence.epoch) || evidence.epoch < 0 ||
      typeof evidence.noteId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(evidence.noteId) ||
      typeof evidence.generation !== 'string' || !/^[1-9][0-9]*$/.test(evidence.generation) ||
      (rotation && (typeof evidence.reservedAt !== 'string' || !evidence.reservedAt))) throw new Error('exact Note recovery evidence required')
  const { normalizeMembership } = require('./writeFenceMembership')
  const [previous] = normalizeMembership([evidence])
  const [replacement] = normalizeMembership([evidence.replacement])
  if (replacement.processBootID === previous.processBootID) throw new Error('different replacement boot required')
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= ttlMs) throw new Error('invalid heartbeat interval')
  const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
  const control = createWriteFenceControlRuntime(new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db)), store, owner, ttlMs, intervalMs)
  try {
    const record = await control.start()
    if (record.phase !== 'open' || record.epoch !== evidence.epoch) throw new Error('rotation fence mismatch')
    const { token } = control.status().lease
    const models = require('./initModels')(db)
    const { NoteAuthority } = require('./realtime/noteAuthority')
    const { recoverRetiredNote } = require('./realtime/noteRecovery')
    const authority = new NoteAuthority(db, replacement)
    const generation = await new WriteFencePostgresMembership(db).locked(async transaction => {
      const query = async (sql, replacements) => (await db.query(sql, { transaction, replacements }))[0]
      const lease = { owner, token }
      const liveLease = 'SELECT id FROM hackmd_write_fence_lease WHERE id=1 AND owner=:owner AND token=:token AND expires_at>clock_timestamp()'
      if ((await query(liveLease + ' FOR UPDATE', lease)).length !== 1) throw new Error('controller lease lost')
      await authority.writer.verifyTransaction(evidence.epoch, transaction)
      if (rotation) {
        const reserved = await query('SELECT id FROM hackmd_realtime_peer_rotation WHERE id=1 AND pod_uid=:podUID AND boot_id=:processBootID AND epoch=:epoch AND reserved_at=CAST(:reservedAt AS timestamptz) FOR SHARE',
          { ...previous, epoch: evidence.epoch, reservedAt: evidence.reservedAt })
        if (reserved.length !== 1) throw new Error('rotation reservation mismatch')
      } else if ((await query('SELECT id FROM hackmd_realtime_peer_rotation WHERE id=1 FOR SHARE', {})).length) {
        throw new Error('active rotation reservation requires rotation recovery')
      }
      if ((await query('SELECT 1 FROM hackmd_write_fence_members WHERE pod_uid=:podUID AND boot_id=:processBootID', previous)).length) throw new Error('reserved boot still registered')
      if ((await query('SELECT 1 FROM hackmd_realtime_peer_certificates WHERE pod_uid=:podUID AND boot_id=:processBootID', replacement)).length !== 1) throw new Error('replacement certificate binding missing')
      const recovered = await recoverRetiredNote({
        authority,
        models,
        noteId: evidence.noteId,
        epoch: evidence.epoch,
        transaction,
        previous: { ...previous, generation: evidence.generation, persistenceReviewed: true }
      })
      if ((await query(liveLease, lease)).length !== 1) throw new Error('controller lease lost')
      return recovered
    })
    await control.close()
    return { recovered: true, noteId: evidence.noteId, generation, replacement }
  } catch (err) {
    control.failClosed()
    throw err
  }
}

exports.recoverRotationNote = options => recoverNoteInternal(options, true)
exports.recoverNote = options => recoverNoteInternal(options, false)
exports.reconcileRotation = reconcileRotation
exports.coldRecover = coldRecover
exports.revokeBoot = revokeBoot
exports.quarantineFence = quarantineFence
