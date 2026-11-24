/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { createFencedUserWriter } = require('../lib/writeFenceUser')
const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
const { WriteFenceStore } = require('../lib/writeFenceStore')
const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')

const describePostgres = process.env.HACKMD_TEST_SESSION_POSTGRES_URL ? describe : describe.skip

describePostgres('User durable epoch PostgreSQL integration (disposable database only)', function () {
  this.timeout(15000)
  let db
  let User
  let runtime
  let api

  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_SESSION_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_session_test') {
      throw new Error('User integration requires localhost/hackmd_session_test (disposable DB)')
    }
    db = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, {
      logging: false, pool: { max: 6, min: 0 }
    })
    User = db.define('EpochTestUser', {
      profileid: { type: Sequelize.STRING, unique: true },
      email: Sequelize.STRING,
      password: Sequelize.STRING,
      profile: Sequelize.TEXT,
      accessToken: Sequelize.TEXT,
      refreshToken: Sequelize.TEXT,
      deleteToken: Sequelize.STRING
    })
    await User.sync({ force: true })
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await db.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 20, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=20, phase='open', generation=NULL")
    runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    api = createFencedUserWriter(User, runtime)
  })

  after(async () => {
    if (db) await db.close()
  })

  it('runs the production User password hooks inside a fenced transaction and rolls back on failure', async () => {
    const RealUser = require('../lib/models/user')(db, Sequelize.DataTypes)
    await RealUser.sync({ force: true })
    const realApi = createFencedUserWriter(RealUser, runtime)
    const [registered, created] = await realApi.registerEmail('password-hook@example.test', 'secret-one')
    assert.strictEqual(created, true)
    assert.notStrictEqual(registered.password, 'secret-one')
    assert(await registered.verifyPassword('secret-one'))
    assert.strictEqual(await registered.verifyPassword('wrong'), false)
    await assert.rejects(runtime.run(async transaction => {
      await registered.update({ password: 'secret-two' }, { transaction })
      throw new Error('abort password update')
    }), /abort password update/)
    const stored = await RealUser.findByPk(registered.id)
    assert(await stored.verifyPassword('secret-one'), 'rolled-back password must remain valid')
    assert.strictEqual(await stored.verifyPassword('secret-two'), false)
    assert.throws(() => runtime.observedEpoch(), /not verified/)
    await runtime.verify()
  })

  it('registers an email, updates OAuth credentials and verifies delete token in PostgreSQL', async () => {
    const [registered] = await api.registerEmail('user@example.test', 'hash')
    assert.strictEqual(registered.email, 'user@example.test')
    const first = await api.updateOAuthProfile('provider-1', '{"name":"a"}', 'a', 'r1')
    const updated = await api.updateOAuthProfile('provider-1', '{"name":"b"}', 'b', 'r2')
    assert.strictEqual(first.id, updated.id)
    assert.strictEqual(await User.count({ where: { profileid: 'provider-1' } }), 1)
    assert.strictEqual((await User.findByPk(first.id)).refreshToken, 'r2')
    await updated.update({ deleteToken: 'delete-1' })
    assert.strictEqual(await api.deleteUser(first.id, 'wrong'), false)
    assert.strictEqual(await api.deleteUser(first.id, 'delete-1'), true)
    assert.strictEqual(await User.count({ where: { profileid: 'provider-1' } }), 0)
  })

  it('reuses an email account regardless of case in PostgreSQL', async () => {
    const [first, created] = await api.registerEmail('MixedCase@example.test', 'first')
    const [second, createdAgain] = await api.registerEmail('mixedcase@EXAMPLE.test', 'second')
    assert.strictEqual(created, true)
    assert.strictEqual(createdAgain, false)
    assert.strictEqual(first.id, second.id)
    assert.strictEqual(await User.count({ where: { id: first.id } }), 1)
  })

  it('prevents concurrent differently-cased registrations with a database unique expression index', async () => {
    await db.query('CREATE UNIQUE INDEX IF NOT EXISTS epoch_test_user_email_lower_unique ON "EpochTestUsers" (lower(email))')
    const results = await Promise.allSettled([
      api.registerEmail('ConcurrentEmail@example.test', 'first'),
      api.registerEmail('concurrentemail@EXAMPLE.test', 'second')
    ])
    const [rows] = await db.query("SELECT id FROM \"EpochTestUsers\" WHERE lower(email)='concurrentemail@example.test'")
    assert.strictEqual(rows.length, 1, 'only one account may be committed')
    const successful = results.filter(result => result.status === 'fulfilled')
    assert(successful.length >= 1, 'at least one registration should succeed')
    // Sequelize may surface a unique violation to the losing request; it must
    // never create a second account or overwrite the winning password.
    for (const result of successful) assert.strictEqual(result.value[0].id, rows[0].id)
    for (const result of results.filter(result => result.status === 'rejected')) {
      assert(result.reason, 'rejected registration must provide an error')
    }
  })

  it('serializes concurrent OAuth updates and blocks writes after epoch draining', async () => {
    await Promise.all([
      api.updateOAuthProfile('concurrent', '{"v":1}', 'a', 'a'),
      api.updateOAuthProfile('concurrent', '{"v":2}', 'b', 'b')
    ])
    assert.strictEqual(await User.count({ where: { profileid: 'concurrent' } }), 1)
    const saved = await User.findOne({ where: { profileid: 'concurrent' } })
    assert(['a', 'b'].includes(saved.accessToken))
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=21, phase='draining', generation='user' WHERE id=1")
    await assert.rejects(api.registerEmail('blocked@example.test', 'hash'), /fence closed|epoch changed/)
    await assert.rejects(api.deleteUser(saved.id, 'token'), /writer fence not verified|fence closed|epoch changed/)
    assert.strictEqual(await User.count({ where: { email: 'blocked@example.test' } }), 0)
  })

  it('makes the controller wait for a committed User OAuth update', async () => {
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=22, phase='open', generation=NULL WHERE id=1")
    await runtime.verify()
    await api.updateOAuthProfile('lock-user', '{}', 'before', 'before')
    let release
    let entered
    const waiting = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const hook = async (user, options) => {
      if (user.profileid === 'lock-user' && user.changed('accessToken')) {
        assert(options.transaction)
        entered()
        await waiting
      }
    }
    User.addHook('beforeUpdate', 'userFenceHold', hook)
    let pending
    let transition
    try {
      pending = api.updateOAuthProfile('lock-user', '{}', 'after', 'after')
      await started
      transition = db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=23, phase='draining', generation='user-lock' WHERE id=1")
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")
        if (rows[0].n >= 1) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(blocked, 'controller must wait for User writer fence lock')
      release()
      await pending
      await transition
      assert.strictEqual((await User.findOne({ where: { profileid: 'lock-user' } })).accessToken, 'after')
      await assert.rejects(api.updateOAuthProfile('lock-user', '{}', 'forbidden', 'forbidden'), /fence closed|epoch changed/)
    } finally {
      release()
      if (pending) await pending.catch(() => {})
      if (transition) await transition.catch(() => {})
      User.removeHook('beforeUpdate', 'userFenceHold')
    }
  })
})
