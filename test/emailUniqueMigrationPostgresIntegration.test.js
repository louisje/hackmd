/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const migration = require('../lib/migrations/20261123210000-email-case-insensitive-unique-postgres')

const describePostgres = process.env.HACKMD_TEST_SESSION_POSTGRES_URL ? describe : describe.skip

describePostgres('Email unique migration PostgreSQL integration (disposable database only)', function () {
  this.timeout(20000)
  let db

  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_SESSION_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_session_test') {
      throw new Error('Email migration integration requires localhost/hackmd_session_test (disposable DB)')
    }
    db = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, { logging: false })
    // Only use an explicitly disposable database; do not alter existing Users.
    const [existing] = await db.query("SELECT to_regclass('public.\"Users\"') AS users")
    if (existing[0].users !== null) throw new Error('Disposable test database already has Users; refusing to overwrite')
    await db.query('CREATE TABLE "Users" (id integer PRIMARY KEY, email text)')
  })

  after(async () => {
    if (db) {
      await db.query('DROP TABLE IF EXISTS "Users"')
      await db.close()
    }
  })

  it('refuses collisions without changing existing rows or creating an index', async () => {
    await db.query("INSERT INTO \"Users\" VALUES (1, 'Same@example.test'), (2, 'same@EXAMPLE.test')")
    await assert.rejects(migration.up({ sequelize: db }), /duplicate accounts/)
    const [rows] = await db.query('SELECT count(*)::integer AS count FROM "Users"')
    assert.strictEqual(rows[0].count, 2)
    const [indexes] = await db.query("SELECT indexname FROM pg_indexes WHERE tablename='Users' AND indexname='users_email_lower_unique'")
    assert.strictEqual(indexes.length, 0)
  })

  it('creates the index and rejects a differently-cased duplicate', async () => {
    await db.query('DELETE FROM "Users" WHERE id=2')
    await migration.up({ sequelize: db })
    await assert.rejects(db.query("INSERT INTO \"Users\" VALUES (3, 'SAME@example.test')"), error => error.parent && error.parent.code === '23505')
    await migration.up({ sequelize: db })
    const [rows] = await db.query('SELECT count(*)::integer AS count FROM "Users"')
    assert.strictEqual(rows[0].count, 1)
  })
})
