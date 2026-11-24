'use strict'

module.exports = {
  up: async function (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence_release_journal (epoch bigint PRIMARY KEY, generation text NOT NULL, targets jsonb NOT NULL, resumed boolean NOT NULL DEFAULT false)')
  },
  down: async function (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('Release journal removal requires offline reconciliation')
  }
}
