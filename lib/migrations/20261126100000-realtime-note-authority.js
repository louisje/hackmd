'use strict'

module.exports = {
  up: async function (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_realtime_note_authority (note_id uuid PRIMARY KEY, generation bigint NOT NULL CHECK (generation > 0), pod_uid text, boot_id text, CHECK ((pod_uid IS NULL) = (boot_id IS NULL)))')
  },
  down: async function (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('Note authority removal requires offline reconciliation')
  }
}
