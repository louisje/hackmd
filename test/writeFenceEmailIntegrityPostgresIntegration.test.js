/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { inspectEmailCollisions } = require('../lib/writeFenceEmailIntegrity')

const describePostgres = process.env.HACKMD_TEST_SESSION_POSTGRES_URL ? describe : describe.skip

describePostgres('Email integrity PostgreSQL preflight (disposable database only)', function () {
  this.timeout(15000)
  let db

  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_SESSION_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_session_test') {
      throw new Error('Email integrity integration requires localhost/hackmd_session_test (disposable DB)')
    }
    db = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, { logging: false })
    // Fixture table lives in a transaction-local temporary schema.
  })

  after(async () => {
    if (db) await db.close()
  })

  it('rejects a second differently-cased email using a real PostgreSQL expression index', async () => {
    await db.transaction(async transaction => {
      await db.query('CREATE TEMP TABLE "Users" (id integer PRIMARY KEY, email text) ON COMMIT DROP', { transaction })
      await db.query('CREATE UNIQUE INDEX test_email_lower_unique ON "Users" (lower(email))', { transaction })
      await db.query("INSERT INTO \"Users\" (id, email) VALUES (1, 'Example@domain.test')", { transaction })
      await assert.rejects(db.query("INSERT INTO \"Users\" (id, email) VALUES (2, 'example@DOMAIN.test')", { transaction }), error => error.parent && error.parent.code === '23505')
      throw new RollbackFixture()
    }).catch(error => {
      if (!(error instanceof RollbackFixture)) throw error
    })
  })

  it('reports case-insensitive duplicates without modifying accounts', async () => {
    // Use a transaction so fixture rows cannot persist beyond this test.
    await db.transaction(async transaction => {
      await db.query('CREATE TEMP TABLE "Users" (id integer PRIMARY KEY, email text) ON COMMIT DROP', { transaction })
      await db.query('INSERT INTO "Users" (id, email) VALUES (-900001, :first), (-900002, :second)', {
        replacements: { first: 'FenceCollision@Example.test', second: 'fencecollision@example.test' }, transaction
      })
      // Preflight accepts a Sequelize-like query interface and can run in the fixture transaction.
      const connection = {
        getDialect: () => db.getDialect(),
        query: sql => db.query(sql, { transaction })
      }
      const rows = await inspectEmailCollisions(connection)
      assert(rows.some(row => row.normalized_email === 'fencecollision@example.test' && row.account_count === 2))
      const [accounts] = await db.query('SELECT count(*)::integer AS count FROM "Users" WHERE id IN (-900001, -900002)', { transaction })
      assert.strictEqual(accounts[0].count, 2)
      throw new RollbackFixture()
    }).catch(error => {
      if (!(error instanceof RollbackFixture)) throw error
    })
  })
})

class RollbackFixture extends Error {}
