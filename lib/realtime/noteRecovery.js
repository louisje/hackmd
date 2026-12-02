'use strict'

// The caller must have retired the exact old boot and reviewed persistence.
function recoveryCallbacks (models, noteId) {
  let note
  return {
    load: async transaction => {
      note = await models.Note.findByPk(noteId, { transaction, lock: transaction.LOCK.UPDATE })
      if (!note) throw new Error('Note missing during journal recovery')
      return { content: note.content, authorship: note.authorship }
    },
    updateAuthorship: models.Note.updateAuthorshipByOperation,
    persist: async (result, transaction) => {
      await note.update({ content: result.content, title: models.Note.parseNoteTitle(result.content), authorship: result.authorship, lastchangeuserId: result.lastChange.authorId, lastchangeAt: new Date(result.lastChange.timestamp) }, { transaction })
    }
  }
}

function recoverRetiredNote ({ authority, models, noteId, previous, epoch, transaction }) {
  return authority.recoverRetired(noteId, previous, epoch, recoveryCallbacks(models, noteId), transaction)
}

function recoverRetiredNoteDuringDrain ({ authority, models, noteId, previous, epoch, drainGeneration, run }) {
  return authority.recoverRetiredDuringDrain(noteId, previous, epoch, drainGeneration, run, recoveryCallbacks(models, noteId))
}

exports.recoverRetiredNote = recoverRetiredNote
exports.recoverRetiredNoteDuringDrain = recoverRetiredNoteDuringDrain

// Only exact retired boots with durable pending receipts are eligible. Replay
// validates journal continuity and the persisted base inside the authority lock.
async function recoverPendingRetiredNotesDuringDrain ({ authority, models, scope }) {
  const { run, epoch, generation: drainGeneration } = scope
  const candidates = await run(async transaction => {
    const [schema] = await authority.db.query("SELECT to_regclass('hackmd_realtime_operation_journal') IS NOT NULL AS journal, to_regclass('hackmd_realtime_operation_checkpoint') IS NOT NULL AS checkpoint", { transaction })
    if (schema[0].journal !== schema[0].checkpoint) throw new Error('partial durable OT schema')
    if (!schema[0].journal) return []
    const [rows] = await authority.db.query(`SELECT a.note_id, a.generation, a.pod_uid, a.boot_id
      FROM hackmd_realtime_note_authority a
      JOIN hackmd_write_fence_retired_boots r ON r.pod_uid=a.pod_uid AND r.boot_id=a.boot_id
      WHERE NOT EXISTS (SELECT 1 FROM hackmd_write_fence_members m WHERE m.pod_uid=a.pod_uid AND m.boot_id=a.boot_id)
      AND EXISTS (SELECT 1 FROM hackmd_realtime_operation_journal j LEFT JOIN hackmd_realtime_operation_checkpoint c ON c.note_id=j.note_id AND c.generation=j.generation WHERE j.note_id=a.note_id AND j.generation=a.generation AND j.applied_revision > COALESCE(c.revision,0))
      ORDER BY a.note_id`, { transaction })
    return rows
  })
  for (const row of candidates) {
    await recoverRetiredNoteDuringDrain({ authority, models, noteId: row.note_id, previous: { podUID: row.pod_uid, processBootID: row.boot_id, generation: String(row.generation), persistenceReviewed: true }, epoch, drainGeneration, run })
  }
  return candidates.length
}

exports.recoverPendingRetiredNotesDuringDrain = recoverPendingRetiredNotesDuringDrain
