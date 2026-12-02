'use strict'

const { WriteFencePostgresWriter } = require('../writeFencePostgresWriter')

// Lock order: global fence, exact membership, then Note authority row.
// No expiry-based takeover. Retired owners require explicit reconciliation.
class NoteAuthority {
  constructor (db, identity) {
    if (!identity || !identity.podUID || !identity.processBootID) throw new TypeError('Note authority identity required')
    this.db = db
    this.writer = new WriteFencePostgresWriter(db, identity)
    this.identity = this.writer.identity
  }

  // Routing hint only: the destination must revalidate ownership on admission.
  // A missing membership never makes an existing authority claimable.
  async resolveOwner (noteId, epoch) {
    return this.writer.run(epoch, async transaction => {
      const [rows] = await this.db.query(`SELECT a.generation, a.pod_uid, a.boot_id,
        EXISTS (SELECT 1 FROM hackmd_write_fence_members m WHERE m.pod_uid=a.pod_uid AND m.boot_id=a.boot_id) AS live
        FROM hackmd_realtime_note_authority a WHERE a.note_id=:noteId`, { replacements: { noteId }, transaction })
      if (!rows.length || rows[0].pod_uid === null) return null
      const row = rows[0]
      if (!row.live) throw new Error('Note authority owner not registered')
      return { podUID: row.pod_uid, processBootID: row.boot_id, generation: String(row.generation) }
    })
  }

  async acquire (noteId, epoch) {
    return this.writer.run(epoch, async transaction => {
      const replacements = { noteId, ...this.identity }
      await this.db.query('INSERT INTO hackmd_realtime_note_authority (note_id, generation, pod_uid, boot_id) VALUES (:noteId, 1, :podUID, :processBootID) ON CONFLICT (note_id) DO NOTHING', { replacements, transaction })
      const [rows] = await this.db.query('SELECT generation, pod_uid, boot_id FROM hackmd_realtime_note_authority WHERE note_id=:noteId FOR UPDATE', { replacements, transaction })
      const row = rows[0]
      if (row.pod_uid === this.identity.podUID && row.boot_id === this.identity.processBootID) return String(row.generation)
      if (row.pod_uid !== null) return null
      await this.assertCheckpointed(noteId, String(row.generation), transaction)
      const [updated] = await this.db.query('UPDATE hackmd_realtime_note_authority SET generation=generation+1, pod_uid=:podUID, boot_id=:processBootID WHERE note_id=:noteId RETURNING generation', { replacements, transaction })
      return String(updated[0].generation)
    })
  }

  // Explicit reconciliation only, after operator-reviewed persistence and
  // durable retirement of the exact previous boot. Never infer from timeout.
  async recoverRetired (noteId, previous, epoch, replay, transaction) {
    if (!previous || !previous.podUID || !previous.processBootID || typeof previous.generation !== 'string' || !/^[1-9][0-9]*$/.test(previous.generation) || previous.persistenceReviewed !== true) throw new TypeError('reviewed previous authority required')
    const recover = async transaction => {
      const replacements = { noteId, oldPod: previous.podUID, oldBoot: previous.processBootID, generation: previous.generation, ...this.identity }
      const [retired] = await this.db.query('SELECT 1 FROM hackmd_write_fence_retired_boots WHERE pod_uid=:oldPod AND boot_id=:oldBoot', { replacements, transaction })
      if (retired.length !== 1) throw new Error('previous authority boot not retired')
      const [locked] = await this.db.query('SELECT generation FROM hackmd_realtime_note_authority WHERE note_id=:noteId AND generation=:generation AND pod_uid=:oldPod AND boot_id=:oldBoot FOR UPDATE', { replacements, transaction })
      if (locked.length !== 1) throw new Error('previous Note authority changed')
      if (replay) {
        const { NoteOperationJournal } = require('./noteOperationJournal')
        await new NoteOperationJournal(this.db, this).replayTransaction({ ...replay, noteId, generation: previous.generation, transaction })
      }
      await this.assertCheckpointed(noteId, previous.generation, transaction)
      const [rows] = await this.db.query('UPDATE hackmd_realtime_note_authority SET generation=generation+1, pod_uid=:podUID, boot_id=:processBootID WHERE note_id=:noteId AND generation=:generation AND pod_uid=:oldPod AND boot_id=:oldBoot RETURNING generation', { replacements, transaction })
      if (rows.length !== 1) throw new Error('previous Note authority changed')
      return String(rows[0].generation)
    }
    if (!transaction) return this.writer.run(epoch, recover)
    await this.writer.verifyTransaction(epoch, transaction)
    return recover(transaction)
  }

  // Replay only: preserve the retired identity and generation throughout Drain.
  // The scoped writer independently verifies the exact epoch and drain generation.
  async recoverRetiredDuringDrain (noteId, previous, epoch, drainGeneration, run, replay) {
    if (!previous || !previous.podUID || !previous.processBootID || typeof previous.generation !== 'string' || !/^[1-9][0-9]*$/.test(previous.generation) || previous.persistenceReviewed !== true || typeof run !== 'function' || !replay) throw new TypeError('reviewed previous authority and drain replay required')
    return run(async transaction => {
      await this.writer.verifyDrainTransaction(epoch, drainGeneration, transaction)
      const replacements = { noteId, oldPod: previous.podUID, oldBoot: previous.processBootID, generation: previous.generation }
      const [retired] = await this.db.query('SELECT 1 FROM hackmd_write_fence_retired_boots WHERE pod_uid=:oldPod AND boot_id=:oldBoot AND NOT EXISTS (SELECT 1 FROM hackmd_write_fence_members WHERE pod_uid=:oldPod AND boot_id=:oldBoot)', { replacements, transaction })
      if (retired.length !== 1) throw new Error('previous authority boot not retired')
      const [locked] = await this.db.query('SELECT generation FROM hackmd_realtime_note_authority WHERE note_id=:noteId AND generation=:generation AND pod_uid=:oldPod AND boot_id=:oldBoot FOR UPDATE', { replacements, transaction })
      if (locked.length !== 1) throw new Error('previous Note authority changed')
      const { NoteOperationJournal } = require('./noteOperationJournal')
      const result = await new NoteOperationJournal(this.db, this).replayTransaction({ ...replay, noteId, generation: previous.generation, transaction })
      await this.assertCheckpointed(noteId, previous.generation, transaction)
      return result
    })
  }

  async verifyTransaction (noteId, generation, epoch, transaction) {
    await this.writer.verifyTransaction(epoch, transaction)
    await this.lockAuthority(noteId, generation, transaction)
  }

  async lockAuthority (noteId, generation, transaction) {
    if (typeof generation !== 'string' || !/^[1-9][0-9]*$/.test(generation) || !transaction) throw new TypeError('valid Note generation and transaction required')
    const [rows] = await this.db.query('SELECT generation FROM hackmd_realtime_note_authority WHERE note_id=:noteId AND generation=:generation AND pod_uid=:podUID AND boot_id=:processBootID FOR UPDATE', { replacements: { noteId, generation, ...this.identity }, transaction })
    if (rows.length !== 1) throw new Error('Note authority lost or unknown')
  }

  async assertCheckpointed (noteId, generation, transaction) {
    const [tables] = await this.db.query("SELECT to_regclass('hackmd_realtime_operation_journal') IS NOT NULL AS present", { transaction })
    if (!tables[0].present) return
    const [rows] = await this.db.query('SELECT EXISTS (SELECT 1 FROM hackmd_realtime_operation_journal j LEFT JOIN hackmd_realtime_operation_checkpoint c ON c.note_id=j.note_id AND c.generation=j.generation WHERE j.note_id=:noteId AND j.generation=:generation AND j.applied_revision > COALESCE(c.revision,0)) AS pending', { replacements: { noteId, generation }, transaction })
    if (rows[0].pending) throw new Error('Note authority has pending journal replay')
  }

  async release (noteId, generation, epoch) {
    return this.writer.run(epoch, async transaction => {
      await this.lockAuthority(noteId, generation, transaction)
      await this.assertCheckpointed(noteId, generation, transaction)
      await this.db.query('UPDATE hackmd_realtime_note_authority SET pod_uid=NULL, boot_id=NULL WHERE note_id=:noteId', { replacements: { noteId }, transaction })
    })
  }
}

exports.NoteAuthority = NoteAuthority
