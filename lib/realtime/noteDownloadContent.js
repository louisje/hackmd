'use strict'

const { replayJournal } = require('./noteJournalReplay')

// One PostgreSQL statement keeps the materialized note, generation,
// checkpoint and committed operations on the same MVCC snapshot.
async function noteDownloadContent (note, db, env = process.env) {
  if (env.CMD_NOTE_DURABLE_OT !== 'true') return note.content
  const [rows] = await db.query(`
    SELECT n.content, COALESCE(c.revision, 0) AS checkpoint,
           COALESCE(j.entries, '[]'::jsonb) AS entries
      FROM "Notes" n
      LEFT JOIN hackmd_realtime_note_authority a ON a.note_id = n.id
      LEFT JOIN hackmd_realtime_operation_checkpoint c
        ON c.note_id = a.note_id AND c.generation = a.generation
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'applied_revision', o.applied_revision,
          'operation', o.operation,
          'authorship_timestamp', o.authorship_timestamp
        ) ORDER BY o.applied_revision) AS entries
          FROM hackmd_realtime_operation_journal o
         WHERE o.note_id = a.note_id AND o.generation = a.generation
           AND o.applied_revision > COALESCE(c.revision, 0)
      ) j ON true
     WHERE n.id = :noteId
  `, { replacements: { noteId: note.id } })
  if (rows.length !== 1) throw new Error('note disappeared during download')
  const { content, checkpoint, entries } = rows[0]
  return replayJournal({ content, checkpoint: Number(checkpoint), entries, updateAuthorship: () => [] }).content
}

exports.noteDownloadContent = noteDownloadContent
