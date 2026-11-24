'use strict'

module.exports = {
  up: async function (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.transaction(async transaction => {
      await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence_membership_lock (id smallint PRIMARY KEY CHECK (id=1))', { transaction })
      await db.query('INSERT INTO hackmd_write_fence_membership_lock VALUES (1) ON CONFLICT DO NOTHING', { transaction })
      await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence_members (pod_uid text PRIMARY KEY, boot_id text NOT NULL)', { transaction })
      await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence_retired_boots (pod_uid text NOT NULL, boot_id text NOT NULL, retired_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (pod_uid, boot_id))', { transaction })
    })
  },
  down: async function (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('Membership removal requires manual offline reconciliation')
  }
}
