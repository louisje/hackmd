'use strict'

module.exports = {
  async up (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.query('ALTER TABLE hackmd_realtime_peer_rotation ADD COLUMN IF NOT EXISTS container_id text')
  },
  async down (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('peer rotation container identity removal requires offline reconciliation')
  }
}
