'use strict'

// The durable fence is already draining, so no new journal append can commit.
// Each poll uses a fresh scoped transaction; never hold locks while sleeping.
async function waitForNoteDrainCheckpoints (db, run, { timeoutMs = 30000, intervalMs = 100 } = {}) {
  if (typeof run !== 'function') throw new TypeError('drain scope required')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const pending = await run(async transaction => {
      const [schema] = await db.query("SELECT to_regclass('hackmd_realtime_operation_journal') IS NOT NULL AS journal, to_regclass('hackmd_realtime_operation_checkpoint') IS NOT NULL AS checkpoint", { transaction })
      if (schema[0].journal !== schema[0].checkpoint) throw new Error('partial durable OT schema')
      if (!schema[0].journal) return false
      const [rows] = await db.query('SELECT 1 FROM hackmd_realtime_operation_journal j LEFT JOIN hackmd_realtime_operation_checkpoint c ON c.note_id=j.note_id AND c.generation=j.generation WHERE j.applied_revision > COALESCE(c.revision,0) LIMIT 1', { transaction })
      return rows.length !== 0
    })
    if (!pending) return
    if (Date.now() >= deadline) throw new Error('global durable checkpoint barrier timed out')
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(0, deadline - Date.now()))))
  }
}

exports.waitForNoteDrainCheckpoints = waitForNoteDrainCheckpoints
