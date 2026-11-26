'use strict'

class NoteOperationJournal {
  constructor (db, authority) {
    this.db = db
    this.authority = authority
  }

  // Caller persists the exact Note payload in this same transaction.
  async checkpoint (noteId, generation, revision, transaction) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError('invalid checkpoint revision')
    await this.authority.lockAuthority(noteId, generation, transaction)
    const replacements = { noteId, generation, revision }
    const [rows] = await this.db.query('SELECT COALESCE((SELECT max(applied_revision) FROM hackmd_realtime_operation_journal WHERE note_id=:noteId AND generation=:generation),0) AS head, COALESCE((SELECT revision FROM hackmd_realtime_operation_checkpoint WHERE note_id=:noteId AND generation=:generation),0) AS checkpoint', { replacements, transaction })
    if (Number(rows[0].head) < revision || Number(rows[0].checkpoint) > revision) throw new Error('checkpoint outside committed range')
    await this.db.query('INSERT INTO hackmd_realtime_operation_checkpoint (note_id,generation,revision) VALUES (:noteId,:generation,:revision) ON CONFLICT (note_id,generation) DO UPDATE SET revision=EXCLUDED.revision', { replacements, transaction })
  }

  async verifyCheckpoint (noteId, generation, revision, transaction) {
    await this.authority.lockAuthority(noteId, generation, transaction)
    const [rows] = await this.db.query('SELECT COALESCE((SELECT max(applied_revision) FROM hackmd_realtime_operation_journal WHERE note_id=:noteId AND generation=:generation),0) AS head, COALESCE((SELECT revision FROM hackmd_realtime_operation_checkpoint WHERE note_id=:noteId AND generation=:generation),0) AS checkpoint', { replacements: { noteId, generation }, transaction })
    if (Number(rows[0].head) !== revision || Number(rows[0].checkpoint) !== revision) throw new Error('durable OT checkpoint not converged')
  }

  async persistCheckpoint ({ noteId, generation, epoch, revision }, persist) {
    if (typeof persist !== 'function') throw new TypeError('checkpoint persistence callback required')
    return this.authority.writer.run(epoch, async transaction => {
      await this.checkpoint(noteId, generation, revision, transaction)
      return persist(transaction)
    })
  }

  async replayTransaction ({ noteId, generation, transaction, load, persist, updateAuthorship }) {
    const { replayJournal } = require('./noteJournalReplay')
    const replacements = { noteId, generation }
    const [checkpoints] = await this.db.query('SELECT revision FROM hackmd_realtime_operation_checkpoint WHERE note_id=:noteId AND generation=:generation', { replacements, transaction })
    const checkpoint = checkpoints.length ? Number(checkpoints[0].revision) : 0
    const [entries] = await this.db.query('SELECT applied_revision, operation, author_id, authorship_timestamp FROM hackmd_realtime_operation_journal WHERE note_id=:noteId AND generation=:generation AND applied_revision>:checkpoint ORDER BY applied_revision', { replacements: { ...replacements, checkpoint }, transaction })
    const payload = await load(transaction)
    const result = replayJournal({ ...payload, checkpoint, entries, updateAuthorship })
    if (entries.length) {
      await persist(result, transaction)
      await this.db.query('INSERT INTO hackmd_realtime_operation_checkpoint (note_id,generation,revision) VALUES (:noteId,:generation,:revision) ON CONFLICT (note_id,generation) DO UPDATE SET revision=EXCLUDED.revision', { replacements: { ...replacements, revision: result.revision }, transaction })
    }
    return result
  }

  async replayOwned ({ noteId, generation, epoch, ...callbacks }) {
    return this.authority.writer.run(epoch, async transaction => {
      await this.authority.lockAuthority(noteId, generation, transaction)
      return this.replayTransaction({ noteId, generation, transaction, ...callbacks })
    })
  }

  // A retry is a lookup, not a new OT operation. Never disclose another
  // author's receipt or accept reuse of an ID with different input.
  async lookupReceipt ({ noteId, generation, epoch, operationId, baseRevision, originalOperation, authorId = null, receiptPrincipal = null }) {
    return this.authority.writer.run(epoch, async transaction => {
      await this.authority.lockAuthority(noteId, generation, transaction)
      const replacements = { noteId, operationId, baseRevision, originalOperation: JSON.stringify(originalOperation), authorId, receiptPrincipal }
      const [rows] = await this.db.query('SELECT generation, applied_revision, (base_revision=:baseRevision AND original_operation=CAST(:originalOperation AS jsonb) AND author_id IS NOT DISTINCT FROM CAST(:authorId AS uuid) AND receipt_principal IS NOT DISTINCT FROM CAST(:receiptPrincipal AS text)) AS matches FROM hackmd_realtime_operation_journal WHERE note_id=:noteId AND operation_id=:operationId', { replacements, transaction })
      if (!rows.length) return null
      if (!rows[0].matches) throw new Error('operation ID conflicts with committed input')
      return { generation: String(rows[0].generation), revision: Number(rows[0].applied_revision) }
    })
  }

  async append (entry, persistAuthor) {
    const { noteId, generation, epoch, operationId, baseRevision, appliedRevision, operation, originalOperation = operation, authorId = null, receiptPrincipal = null, authorshipTimestamp = Date.now() } = entry
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 || !Number.isSafeInteger(appliedRevision) || appliedRevision <= baseRevision || !Array.isArray(operation)) throw new TypeError('invalid journal operation')
    return this.authority.writer.run(epoch, async transaction => {
      await this.authority.lockAuthority(noteId, generation, transaction)
      const replacements = { noteId, generation, epoch, operationId, baseRevision, appliedRevision, operation: JSON.stringify(operation), originalOperation: JSON.stringify(originalOperation), authorId, receiptPrincipal, authorshipTimestamp }
      const [existing] = await this.db.query('SELECT generation, applied_revision FROM hackmd_realtime_operation_journal WHERE note_id=:noteId AND operation_id=:operationId', { replacements, transaction })
      if (existing.length) throw new Error('operation already committed; reconciliation required')
      const [rows] = await this.db.query('SELECT GREATEST(COALESCE((SELECT max(applied_revision) FROM hackmd_realtime_operation_journal WHERE note_id=:noteId AND generation=:generation),0), COALESCE((SELECT revision FROM hackmd_realtime_operation_checkpoint WHERE note_id=:noteId AND generation=:generation),0)) AS head', { replacements, transaction })
      if (String(rows[0].head) !== String(appliedRevision - 1)) throw new Error('journal revision discontinuity')
      await this.db.query('INSERT INTO hackmd_realtime_operation_journal (note_id,generation,epoch,operation_id,base_revision,applied_revision,original_operation,operation,author_id,receipt_principal,authorship_timestamp) VALUES (:noteId,:generation,:epoch,:operationId,:baseRevision,:appliedRevision,CAST(:originalOperation AS jsonb),CAST(:operation AS jsonb),:authorId,:receiptPrincipal,:authorshipTimestamp)', { replacements, transaction })
      if (persistAuthor) await persistAuthor(transaction)
      return appliedRevision
    })
  }
}

exports.NoteOperationJournal = NoteOperationJournal
