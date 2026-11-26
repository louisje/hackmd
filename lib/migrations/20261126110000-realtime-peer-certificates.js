'use strict'
module.exports = {
  async up (queryInterface) {
    if (queryInterface.sequelize.getDialect() !== 'postgres') return
    await queryInterface.sequelize.query(`CREATE TABLE hackmd_realtime_peer_certificates (
      fingerprint text PRIMARY KEY,
      pod_uid text NOT NULL,
      boot_id text NOT NULL,
      UNIQUE (pod_uid, boot_id)
    )`)
  },
  async down (queryInterface) { if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('peer certificate registry requires offline reconciliation') }
}
