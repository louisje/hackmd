'use strict'

// Read-only PostgreSQL preflight. Never mutate existing accounts implicitly.
async function inspectEmailCollisions (sequelize) {
  if (!sequelize || typeof sequelize.query !== 'function' ||
      typeof sequelize.getDialect !== 'function' || sequelize.getDialect() !== 'postgres') {
    throw new TypeError('PostgreSQL Sequelize connection required')
  }
  const [rows] = await sequelize.query(`
    SELECT lower(email) AS normalized_email, count(*)::integer AS account_count
    FROM "Users"
    WHERE email IS NOT NULL
    GROUP BY lower(email)
    HAVING count(*) > 1
    ORDER BY lower(email)
  `)
  return rows
}

exports.inspectEmailCollisions = inspectEmailCollisions
