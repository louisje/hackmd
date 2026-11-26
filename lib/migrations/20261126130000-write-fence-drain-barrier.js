'use strict'
module.exports = {
  async up (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.query(`CREATE TABLE IF NOT EXISTS hackmd_write_fence_drain_ready (
      epoch bigint NOT NULL, generation text NOT NULL, pod_uid text NOT NULL, boot_id text NOT NULL,
      PRIMARY KEY (epoch, generation, pod_uid, boot_id))`)
  },
  async down (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('drain barrier removal requires offline reconciliation')
  }
}
