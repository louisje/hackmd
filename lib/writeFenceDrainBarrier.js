'use strict'

async function waitForDrainReady (db, identity, scope, { timeoutMs = 30000, intervalMs = 100 } = {}) {
  const replacements = { ...identity, epoch: scope.epoch, generation: scope.generation }
  await scope.run(transaction => db.query(`INSERT INTO hackmd_write_fence_drain_ready (epoch,generation,pod_uid,boot_id)
    VALUES (:epoch,:generation,:podUID,:processBootID) ON CONFLICT DO NOTHING`, { replacements, transaction }))
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const ready = await scope.run(async transaction => {
      const [rows] = await db.query(`SELECT 1 FROM hackmd_write_fence_members m WHERE NOT EXISTS (
        SELECT 1 FROM hackmd_write_fence_drain_ready r WHERE r.epoch=:epoch AND r.generation=:generation AND r.pod_uid=m.pod_uid AND r.boot_id=m.boot_id) LIMIT 1`, { replacements, transaction })
      return rows.length === 0
    })
    if (ready) return
    if (Date.now() >= deadline) throw new Error('distributed drain readiness timed out')
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}
exports.waitForDrainReady = waitForDrainReady
