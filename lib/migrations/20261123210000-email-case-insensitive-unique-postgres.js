'use strict'

// PostgreSQL-only migration. Never merge, delete, or rewrite existing accounts.
// Other dialects require a separately designed equivalent constraint.
module.exports = {
  up: async function (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return

    await db.transaction(async transaction => {
      // Serialize competing registrations and migrations during preflight/index creation.
      await db.query('LOCK TABLE "Users" IN SHARE ROW EXCLUSIVE MODE', { transaction })
      const [duplicates] = await db.query(`
        SELECT lower(email) AS email, count(*)::integer AS count
        FROM "Users" WHERE email IS NOT NULL
        GROUP BY lower(email) HAVING count(*) > 1 LIMIT 1
      `, { transaction })
      if (duplicates.length) {
        throw new Error('Email unique index migration blocked: case-insensitive duplicate accounts exist; resolve manually first')
      }
      await db.query('CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON "Users" (lower(email))', { transaction })
    })
  },

  down: async function (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.query('DROP INDEX IF EXISTS users_email_lower_unique')
  }
}
