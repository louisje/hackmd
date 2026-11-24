'use strict'

module.exports = {
  up: async function (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.transaction(async transaction => {
      await db.query('CREATE UNIQUE INDEX IF NOT EXISTS authors_note_id_user_id ON "Authors" ("noteId", "userId")', { transaction })
      await db.query('CREATE TABLE IF NOT EXISTS "Sessions" ("sid" VARCHAR(36) PRIMARY KEY, "expires" TIMESTAMP WITH TIME ZONE, "data" TEXT, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL)', { transaction })
    })
  },
  down: async function (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('Startup schema removal requires offline reconciliation')
  }
}
