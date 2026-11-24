/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const http = require('http')
const express = require('express')
const Sequelize = require('sequelize')
const session = require('express-session')
const SequelizeStore = require('connect-session-sequelize')(session.Store)
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { instrumentSessionStore } = require('../lib/writeDrainSessionStore')
const { createSessionRequestDrainMiddleware } = require('../lib/writeDrainSessionRequest')

const describePostgres = process.env.HACKMD_TEST_SESSION_POSTGRES_URL ? describe : describe.skip

describePostgres('Session Store PostgreSQL integration (disposable database only)', function () {
  this.timeout(15000)
  let db
  let store
  let gate

  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_SESSION_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_session_test') {
      throw new Error('Session integration requires localhost/hackmd_session_test (disposable DB)')
    }
    db = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, { logging: false, pool: { max: 5, min: 0 } })
    gate = new WriteDrainGate()
    store = instrumentSessionStore(new SequelizeStore({ db, checkExpirationInterval: 0 }), gate)
    await db.sync({ force: true })
  })

  after(async () => {
    if (store) store.stopExpiringSessions()
    if (db) await db.close()
  })

  it('waits for a real PostgreSQL Session row lock before freezing', async () => {
    await store.set('session-lock', { cookie: {} })
    const transaction = await db.transaction()
    try {
      await store.sessionModel.findOne({ where: { sid: 'session-lock' }, transaction, lock: transaction.LOCK.UPDATE })
      const pending = store.touch('session-lock', { cookie: {} })
      let settled = false
      pending.then(() => { settled = true }, () => { settled = true })
      gate.begin('g1')
      assert.strictEqual(gate.status().activeWrites, 1)
      assert.throws(() => gate.freeze('g1'), /not safely drained/)
      await transaction.commit()
      await pending
      assert.strictEqual(settled, true)
      await gate.waitForIdle()
      assert.strictEqual(gate.freeze('g1').phase, 'frozen')
    } finally {
      if (!transaction.finished) await transaction.rollback()
    }
  })

  it('tracks callback-only PostgreSQL Session writes until the row lock releases', async () => {
    const callbackGate = new WriteDrainGate()
    const underlying = new SequelizeStore({ db, checkExpirationInterval: 0 })
    const callbackStore = instrumentSessionStore({
      sessionModel: underlying.sessionModel,
      touch (sid, data, callback) {
        // Emulate callback-only: discard returned Promise but retain real PG callback.
        underlying.touch(sid, data, callback)
      }
    }, callbackGate)
    await underlying.set('callback-lock', { cookie: {} })
    const transaction = await db.transaction()
    try {
      await callbackStore.sessionModel.findOne({ where: { sid: 'callback-lock' }, transaction, lock: transaction.LOCK.UPDATE })
      let callbackError
      let callbackFinished = false
      const pending = callbackStore.touch('callback-lock', { cookie: {} }, err => {
        callbackError = err
        callbackFinished = true
      })
      callbackGate.begin('callback-pg')
      assert.strictEqual(callbackGate.status().activeWrites, 1)
      assert.throws(() => callbackGate.freeze('callback-pg'), /not safely drained/)
      await transaction.commit()
      await pending
      await callbackGate.waitForIdle()
      assert.strictEqual(callbackFinished, true)
      assert.ifError(callbackError)
      assert.strictEqual(callbackGate.freeze('callback-pg').phase, 'frozen')
    } finally {
      if (!transaction.finished) await transaction.rollback()
      underlying.stopExpiringSessions()
    }
  })

  it('persists an admitted HTTP session after drain begins, then freezes', async () => {
    const requestGate = new WriteDrainGate()
    const requestStore = instrumentSessionStore(new SequelizeStore({ db, checkExpirationInterval: 0 }), requestGate)
    const app = express()
    app.use(createSessionRequestDrainMiddleware(requestGate))
    app.use(session({ secret: 'test secret', resave: false, saveUninitialized: true, store: requestStore }))
    let release
    let started
    const startedPromise = new Promise(resolve => { started = resolve })
    app.get('/', (req, res) => {
      req.session.testMarker = 'saved-after-drain'
      const pending = new Promise(resolve => { release = resolve })
      pending.then(() => res.end('ok'))
      started()
    })
    const server = http.createServer(app)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const request = () => new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port: server.address().port }, res => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      }).on('error', reject)
    })
    try {
      const pending = request()
      await startedPromise
      requestGate.begin('http-pg')
      assert.strictEqual(await request(), 503)
      assert.throws(() => requestGate.freeze('http-pg'), /not safely drained/)
      release()
      assert.strictEqual(await pending, 200)
      await requestGate.waitForIdle()
      assert.strictEqual(requestGate.freeze('http-pg').phase, 'frozen')
      const saved = await requestStore.sessionModel.findOne({ order: [['createdAt', 'DESC']] })
      assert.ok(saved)
      assert.strictEqual(JSON.parse(saved.data).testMarker, 'saved-after-drain')
    } finally {
      await new Promise(resolve => server.close(resolve))
      requestStore.stopExpiringSessions()
    }
  })

  it('composes local drain and durable Session wrappers without startup writes', async () => {
    const { instrumentSessionEpochFence } = require('../lib/writeFenceSessionStore')
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await db.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 0, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=0, phase='open', generation=NULL")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    const local = new WriteDrainGate()
    const raw = new SequelizeStore({ db, checkExpirationInterval: 10000 })
    const fenced = instrumentSessionStore(instrumentSessionEpochFence(raw, runtime, { startCleanup: false }), local)
    try {
      assert(!raw._expirationInterval)
      await runtime.verify()
      raw.startExpiringSessions()
      assert(raw._expirationInterval)
      await fenced.set('dual-session', { cookie: {}, marker: 'saved' })
      local.begin('dual')
      await assert.rejects(fenced.destroy('dual-session'), /drain active/)
      await local.waitForIdle()
      assert.strictEqual(local.freeze('dual').phase, 'frozen')
      assert.strictEqual(await raw.sessionModel.count({ where: { sid: 'dual-session' } }), 1)
      const other = instrumentSessionStore(instrumentSessionEpochFence(new SequelizeStore({ db, checkExpirationInterval: 0 }), runtime), new WriteDrainGate())
      await db.query("UPDATE hackmd_write_fence SET epoch=1, phase='draining', generation='dual' WHERE id=1")
      await assert.rejects(other.destroy('dual-session'), /fence closed|epoch changed/)
      assert.strictEqual(await raw.sessionModel.count({ where: { sid: 'dual-session' } }), 1)
    } finally {
      raw.stopExpiringSessions()
    }
  })

  it('holds a durable epoch fence lock through real Session set/touch/destroy', async () => {
    const { instrumentSessionEpochFence } = require('../lib/writeFenceSessionStore')
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await db.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 0, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=0, phase='open', generation=NULL")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    const fenced = instrumentSessionEpochFence(new SequelizeStore({ db, checkExpirationInterval: 0 }), runtime)
    try {
      await fenced.set('epoch-session', { cookie: {}, marker: 'initial' })
      await fenced.touch('epoch-session', { cookie: {} })
      const saved = await fenced.sessionModel.findOne({ where: { sid: 'epoch-session' } })
      assert.strictEqual(JSON.parse(saved.data).marker, 'initial')
      await db.query("UPDATE hackmd_write_fence SET epoch=1, phase='draining', generation='g1' WHERE id=1")
      await assert.rejects(fenced.set('epoch-session', { cookie: {}, marker: 'forbidden' }), /fence closed|epoch changed/)
      await assert.rejects(fenced.destroy('epoch-session'), /writer fence not verified|fence closed|epoch changed/)
      const unchanged = await fenced.sessionModel.findOne({ where: { sid: 'epoch-session' } })
      assert.strictEqual(JSON.parse(unchanged.data).marker, 'initial')
    } finally {
      fenced.stopExpiringSessions()
    }
  })

  it('blocks controller epoch transition until an admitted Session update commits', async () => {
    const { instrumentSessionEpochFence } = require('../lib/writeFenceSessionStore')
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=2, phase='open', generation=NULL WHERE id=1")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    const fenced = instrumentSessionEpochFence(new SequelizeStore({ db, checkExpirationInterval: 0 }), runtime)
    await fenced.set('epoch-lock-session', { cookie: {}, marker: 'before' })
    let release
    let entered
    const started = new Promise(resolve => { entered = resolve })
    const waiting = new Promise(resolve => { release = resolve })
    const hook = async (instance, options) => {
      if (instance.sid === 'epoch-lock-session' && instance.changed('data')) {
        assert(options.transaction)
        entered()
        await waiting
      }
    }
    fenced.sessionModel.addHook('beforeUpdate', 'epochSessionLockHold', hook)
    let pending
    let transition
    try {
      pending = fenced.set('epoch-lock-session', { cookie: {}, marker: 'after' })
      await started
      transition = db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=3, phase='draining', generation='g3' WHERE id=1")
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")
        if (rows[0].n >= 1) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(blocked, 'controller update must wait for Session writer fence lock')
      release()
      await pending
      await transition
      const saved = await fenced.sessionModel.findOne({ where: { sid: 'epoch-lock-session' } })
      assert.strictEqual(JSON.parse(saved.data).marker, 'after')
      await assert.rejects(fenced.touch('epoch-lock-session', { cookie: {} }), /fence closed|epoch changed/)
    } finally {
      release()
      if (pending) await pending.catch(() => {})
      if (transition) await transition.catch(() => {})
      fenced.sessionModel.removeHook('beforeUpdate', 'epochSessionLockHold')
      fenced.stopExpiringSessions()
    }
  })

  it('handles concurrent durable Session sets for the same sid', async () => {
    const { instrumentSessionEpochFence } = require('../lib/writeFenceSessionStore')
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=4, phase='open', generation=NULL WHERE id=1")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    const fenced = instrumentSessionEpochFence(new SequelizeStore({ db, checkExpirationInterval: 0 }), runtime)
    try {
      await Promise.all([
        fenced.set('epoch-concurrent-session', { cookie: {}, marker: 'a' }),
        fenced.set('epoch-concurrent-session', { cookie: {}, marker: 'b' })
      ])
      assert.strictEqual(await fenced.sessionModel.count({ where: { sid: 'epoch-concurrent-session' } }), 1)
      const saved = await fenced.sessionModel.findOne({ where: { sid: 'epoch-concurrent-session' } })
      assert(['a', 'b'].includes(JSON.parse(saved.data).marker))
    } finally {
      fenced.stopExpiringSessions()
    }
  })

  it('persists extended Session fields in the same durable PostgreSQL transaction', async () => {
    const { instrumentSessionEpochFence } = require('../lib/writeFenceSessionStore')
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=5, phase='open', generation=NULL WHERE id=1")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    const customModel = db.define('ExtendedSession', {
      sid: { type: Sequelize.STRING(36), primaryKey: true },
      expires: Sequelize.DATE,
      data: Sequelize.TEXT,
      tenant: Sequelize.STRING(64)
    }, { tableName: 'ExtendedSessions' })
    await customModel.sync({ force: true })
    const fenced = instrumentSessionEpochFence(new SequelizeStore({
      db,
      table: 'ExtendedSession',
      modelKey: 'ExtendedSession',
      checkExpirationInterval: 0,
      extendDefaultFields: (defaults, data) => ({ ...defaults, tenant: data.tenant })
    }), runtime)
    try {
      await fenced.set('extended-pg', { cookie: {}, tenant: 'alpha', marker: 1 })
      await fenced.set('extended-pg', { cookie: {}, tenant: 'beta', marker: 2 })
      let saved = await customModel.findOne({ where: { sid: 'extended-pg' } })
      assert.strictEqual(saved.tenant, 'beta')
      assert.strictEqual(JSON.parse(saved.data).marker, 2)
      await fenced.touch('extended-pg', { cookie: {} })
      saved = await customModel.findOne({ where: { sid: 'extended-pg' } })
      assert.strictEqual(saved.tenant, 'beta')
      await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=6, phase='draining', generation='extended' WHERE id=1")
      await assert.rejects(fenced.set('extended-pg', { cookie: {}, tenant: 'forbidden' }), /fence closed|epoch changed/)
      saved = await customModel.findOne({ where: { sid: 'extended-pg' } })
      assert.strictEqual(saved.tenant, 'beta')
    } finally {
      fenced.stopExpiringSessions()
    }
  })

  it('stops the real PostgreSQL expiry timer when durable epoch admission closes', async () => {
    const { instrumentSessionEpochFence } = require('../lib/writeFenceSessionStore')
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=7, phase='open', generation=NULL WHERE id=1")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    let reported
    let notify
    const notified = new Promise(resolve => { notify = resolve })
    const fenced = instrumentSessionEpochFence(new SequelizeStore({
      db,
      checkExpirationInterval: 20,
      onExpiryCleanupError: err => { reported = err; notify() }
    }), runtime)
    try {
      // Ensure the callback is not triggered by the initial open epoch.
      fenced.stopExpiringSessions()
      await fenced.set('epoch-expiry-session', {
        cookie: { expires: new Date(Date.now() - 1000) }
      })
      const before = await fenced.sessionModel.count({ where: { sid: 'epoch-expiry-session' } })
      assert.strictEqual(before, 1)
      await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=8, phase='draining', generation='expiry' WHERE id=1")
      fenced.startExpiringSessions()
      await Promise.race([
        notified,
        new Promise((resolve, reject) => setTimeout(() => reject(new Error('expiry timer did not report fence failure')), 3000))
      ])
      assert(reported)
      assert.match(reported.message, /fence closed|epoch changed/)
      assert.strictEqual(fenced.lastExpiryCleanupError, reported)
      assert.strictEqual(fenced._expirationInterval, null)
      assert.strictEqual(await fenced.sessionModel.count({ where: { sid: 'epoch-expiry-session' } }), 1)
    } finally {
      fenced.stopExpiringSessions()
    }
  })

  it('does not modify PostgreSQL after freeze', async () => {
    const before = await store.sessionModel.count()
    await assert.rejects(store.set('session-after-freeze', { cookie: {} }), /drain active/)
    assert.strictEqual(await store.sessionModel.count(), before)
  })
})
