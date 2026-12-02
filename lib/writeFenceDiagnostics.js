'use strict'

async function inspectFenceDiagnostics (db) {
  if (db.getDialect() !== 'postgres') throw new Error('PostgreSQL required')
  return db.transaction({ isolationLevel: 'REPEATABLE READ' }, async transaction => {
    await db.query('SET TRANSACTION READ ONLY', { transaction })
    const query = async sql => (await db.query(sql, { transaction }))[0]
    const [fence] = await query('SELECT epoch, generation, phase FROM hackmd_write_fence WHERE id=1')
    const [lease] = await query('SELECT owner, token, expires_at AS "expiresAt", COALESCE(expires_at > clock_timestamp(), false) AS active FROM hackmd_write_fence_lease WHERE id=1')
    if (!fence || !lease) throw new Error('durable fence metadata missing')
    const members = await query('SELECT pod_uid AS "podUID", boot_id AS "processBootID" FROM hackmd_write_fence_members ORDER BY pod_uid')
    const pending = await query('SELECT epoch, generation, targets FROM hackmd_write_fence_release_journal WHERE NOT resumed ORDER BY epoch')
    const [schema] = await query("SELECT to_regclass('hackmd_realtime_peer_rotation') IS NOT NULL AS present")
    const rotation = schema.present ? (await query('SELECT pod_uid AS "podUID", boot_id AS "processBootID", epoch, reserved_at::text AS "reservedAt" FROM hackmd_realtime_peer_rotation WHERE id=1'))[0] || null : null
    return { fence, lease, members, pending, rotation, readOnly: true, safeToRevoke: false, safeToForceOpen: false }
  })
}
exports.inspectFenceDiagnostics = inspectFenceDiagnostics
