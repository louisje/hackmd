/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const Sequelize = require('sequelize')
const Umzug = require('umzug')
const url = process.env.HACKMD_TEST_LEGACY_POSTGRES_URL
const migrationDir = path.resolve(__dirname, '../lib/migrations')
const names = fs.readdirSync(migrationDir).filter(n => /^\d+.*\.js$/.test(n)).sort()
const legacy = names.filter(n => n < '202611')
const base = '20261124120000-write-fence-base-postgres.js'
const rotation = '20261126140000-realtime-peer-rotation.js'
const describePostgres = url ? describe : describe.skip

describePostgres('Legacy Snapshot migration on disposable PostgreSQL 17', function () {
  this.timeout(60000)
  let db
  let owned = false
  const user = '00000000-0000-4000-8000-000000000001'
  const note = '00000000-0000-4000-8000-000000000002'
  const revision = '00000000-0000-4000-8000-000000000003'
  function migrator () {
    return new Umzug({
      storage: 'sequelize',
      storageOptions: { sequelize: db },
      migrations: { params: [db.getQueryInterface(), Sequelize], path: migrationDir, pattern: /\.js$/, customResolver: file => require(file) }
    })
  }
  async function migrate (files) {
    await migrator().up(files)
  }
  async function content () {
    const result = {}
    for (const table of ['Users', 'Notes', 'Revisions']) {
      const [rows] = await db.query('SELECT * FROM "' + table + '" ORDER BY id')
      result[table] = rows
    }
    return result
  }
  async function count () {
    const [rows] = await db.query('SELECT count(*)::integer AS n FROM "SequelizeMeta"')
    return rows[0].n
  }
  async function verify (expected) {
    assert.strictEqual(await count(), 30)
    assert.deepStrictEqual(await content(), expected)
    const [rows] = await db.query("SELECT tgname FROM pg_trigger WHERE tgrelid=to_regclass('hackmd_write_fence') AND tgname='hackmd_guard_peer_rotation' AND NOT tgisinternal")
    assert.strictEqual(rows.length, 1)
    const [columns] = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='hackmd_realtime_peer_rotation' AND column_name='container_id'")
    assert.strictEqual(columns.length, 1)
    await migrator().up()
    assert.strictEqual(await count(), 30)
  }
  before(async () => {
    const target = new URL(url)
    assert(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
    assert.strictEqual(target.pathname, '/hackmd_legacy_test')
    db = new Sequelize(url, { logging: false })
    const [version] = await db.query("SELECT current_setting('server_version_num') AS server_version_num")
    assert.strictEqual(Math.floor(Number(version[0].server_version_num) / 10000), 17)
    const [tables] = await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")
    assert.strictEqual(tables.length, 0, 'Refusing nonempty database')
    owned = true
  })
  beforeEach(async () => {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    await db.query('CREATE TABLE "SequelizeMeta" (name varchar(255) PRIMARY KEY)')
    await migrate(legacy)
    assert.strictEqual(await count(), 19)
    await db.query('INSERT INTO "Users" (id,email) VALUES (:user, :email)', { replacements: { user, email: 'legacy@example.test' } })
    await db.query('INSERT INTO "Notes" (id,"ownerId",content) VALUES (:note,:user,:content)', { replacements: { note, user, content: 'legacy note' } })
    await db.query('INSERT INTO "Revisions" (id,"noteId",content) VALUES (:revision,:note,:content)', { replacements: { revision, note, content: 'legacy revision' } })
  })
  after(async () => {
    if (db) {
      if (owned) await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
      await db.close()
    }
  })
  it('upgrades all 19 legacy migrations with no external fence initialization', async () => {
    const expected = await content()
    await migrator().up()
    await verify(expected)
  })
  it('resumes the exact 27-migration partial upgrade', async () => {
    const expected = await content()
    await migrate(names.filter(n => n >= '202611' && n < rotation && n !== base))
    assert.strictEqual(await count(), 27)
    await migrator().up()
    await verify(expected)
  })
  it('preserves existing frozen fence and active lease across upgrade and retry', async () => {
    const expected = await content()
    await require(path.join(migrationDir, base)).up(db.getQueryInterface())
    await db.query("UPDATE hackmd_write_fence SET revision=42,epoch=9,phase='frozen',generation='legacy-generation'; UPDATE hackmd_write_fence_lease SET owner='legacy-controller',token=77,expires_at='2099-01-01T00:00:00Z'")
    const state = async () => {
      const [fence] = await db.query('SELECT * FROM hackmd_write_fence')
      const [lease] = await db.query('SELECT * FROM hackmd_write_fence_lease')
      return { fence, lease }
    }
    const previous = await state()
    await migrator().up()
    await verify(expected)
    assert.deepStrictEqual(await state(), previous)
  })
})
