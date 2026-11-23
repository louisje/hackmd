/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { EventEmitter } = require('events')
const mock = require('mock-require')
const sinon = require('sinon')
const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
const { WriteFenceStore } = require('../lib/writeFenceStore')
const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')

const describePostgres = process.env.HACKMD_TEST_POSTGRES_URL ? describe : describe.skip

describePostgres('revision PostgreSQL integration (isolated database only)', function () {
  this.timeout(15000)
  let sequelize
  let Note
  let Revision

  before(async () => {
    // sync({ force: true }) drops tables. Never run against a shared DB.
    const url = new URL(process.env.HACKMD_TEST_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_revision_test') {
      throw new Error('PostgreSQL integration requires localhost/hackmd_revision_test (disposable DB)')
    }
    sequelize = new Sequelize(process.env.HACKMD_TEST_POSTGRES_URL, { logging: false, pool: { max: 5, min: 0 } })
    sequelize.stripNullByte = value => String(value).split(String.fromCharCode(0)).join('')
    sequelize.processData = (value, fallback, parse) => value == null ? fallback : (parse ? parse(value) : value)
    Note = sequelize.define('Note', {
      id: { type: Sequelize.UUID, primaryKey: true },
      content: Sequelize.TEXT,
      authorship: Sequelize.JSON,
      lastchangeAt: Sequelize.DATE,
      savedAt: Sequelize.DATE
    })
    Revision = require('../lib/models/revision')(sequelize, Sequelize)
    Revision.associate({ Note })
    await sequelize.sync({ force: true })
  })

  after(async () => {
    if (sequelize) await sequelize.close()
  })

  it('keeps the durable fence locked while revision waits on Note', async () => {
    await sequelize.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await sequelize.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 0, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=0, phase='open', generation=NULL")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(sequelize)), sequelize)
    await runtime.verify()
    Revision.setWriterFence(runtime)
    const note = await Note.create({ id: '88888888-8888-4888-8888-888888888888', content: 'one', authorship: [] })
    const holder = await sequelize.transaction()
    let save
    let transition
    try {
      await Note.findByPk(note.id, { transaction: holder, lock: holder.LOCK.UPDATE })
      save = new Promise(resolve => Revision.saveNoteRevision(note, err => resolve(err)))
      const countBlocked = async () => {
        const [rows] = await sequelize.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")
        return rows[0].n
      }
      let waiting = false
      for (let i = 0; i < 50; i++) {
        if (await countBlocked() >= 1) { waiting = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(waiting, 'revision must wait on Note lock')
      transition = sequelize.query("UPDATE hackmd_write_fence SET epoch=1, phase='draining', generation='g1' WHERE id=1")
      let bothBlocked = false
      for (let i = 0; i < 50; i++) {
        if (await countBlocked() >= 2) { bothBlocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(bothBlocked, 'controller must wait for revision fence lock')
    } finally {
      if (!holder.finished) await holder.commit()
      if (save) assert.strictEqual(await save, null)
      if (transition) await transition
      Revision.setWriterFence(null)
    }
    assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
    Revision.setWriterFence(runtime)
    try {
      const rejected = await new Promise(resolve => Revision.saveNoteRevision(note, err => resolve(err)))
      assert.match(String(rejected), /fence closed or epoch changed/)
    } finally {
      Revision.setWriterFence(null)
    }
  })

  it('rolls back revision insert when savedAt update fails', async () => {
    const note = await Note.create({ id: '11111111-1111-4111-8111-111111111111', content: 'one', authorship: [] })
    const error = new Error('intentional savedAt failure')
    const hook = () => { throw error }
    Note.addHook('beforeUpdate', 'testFailSavedAt', hook)
    try {
      const result = await new Promise(resolve => Revision.saveNoteRevision(note, err => resolve(err)))
      assert(result)
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 0)
    } finally {
      Note.removeHook('beforeUpdate', 'testFailSavedAt')
    }
  })

  it('waits for a real PostgreSQL FOR UPDATE lock', async () => {
    const note = await Note.create({ id: '33333333-3333-4333-8333-333333333333', content: 'locked', authorship: [] })
    const holder = await sequelize.transaction()
    try {
      await Note.findByPk(note.id, { transaction: holder, lock: holder.LOCK.UPDATE })
      let finished = false
      const save = new Promise((resolve, reject) => Revision.saveNoteRevision(note, err => {
        finished = true
        if (err) reject(err)
        else resolve()
      }))
      // PostgreSQL's pg_stat_activity confirms the second transaction is
      // waiting on a lock, rather than relying only on a short timer.
      let blocked = false
      for (let i = 0; i < 40; i++) {
        const [rows] = await sequelize.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()")
        if (rows[0].waiting > 0) {
          blocked = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.strictEqual(blocked, true, 'revision transaction did not wait for row lock')
      assert.strictEqual(finished, false)
      await holder.commit()
      await save
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
    } finally {
      if (!holder.finished) await holder.rollback()
    }
  })

  it('rolls back and releases row lock when diff worker times out', async () => {
    const note = await Note.create({ id: '44444444-4444-4444-8444-444444444444', content: 'before', authorship: [] })
    await new Promise((resolve, reject) => Revision.saveNoteRevision(note, err => err ? reject(err) : resolve()))
    await note.update({ content: 'after' })
    const worker = new EventEmitter()
    const state = { sent: false }
    let killed = false
    worker.send = () => { state.sent = true }
    worker.kill = () => { killed = true }
    const revisionPath = require.resolve('../lib/models/revision')
    const cached = require.cache[revisionPath]
    const isolated = new Sequelize(process.env.HACKMD_TEST_POSTGRES_URL, { logging: false, pool: { max: 3, min: 0 } })
    isolated.stripNullByte = sequelize.stripNullByte
    isolated.processData = sequelize.processData
    isolated.define('Note', {
      id: { type: Sequelize.UUID, primaryKey: true },
      content: Sequelize.TEXT,
      authorship: Sequelize.JSON,
      lastchangeAt: Sequelize.DATE,
      savedAt: Sequelize.DATE
    })
    let clock
    try {
      mock('child_process', { fork: () => worker })
      delete require.cache[revisionPath]
      const IsolatedRevision = require('../lib/models/revision')(isolated, Sequelize)
      await isolated.authenticate()
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const pending = new Promise(resolve => IsolatedRevision.saveNoteRevision(note, err => resolve(err)))
      for (let i = 0; i < 200 && !state.sent; i++) {
        await new Promise(resolve => setImmediate(resolve))
      }
      assert(state.sent, 'diff worker was not invoked')
      clock.tick(30000)
      clock.restore()
      clock = null
      assert.match(String(await pending), /dmp worker timed out/)
      assert(killed)
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
      const competing = await sequelize.transaction()
      try {
        await Note.findByPk(note.id, { transaction: competing, lock: competing.LOCK.UPDATE })
        await competing.commit()
      } finally {
        if (!competing.finished) await competing.rollback()
      }
    } finally {
      if (clock) clock.restore()
      mock.stop('child_process')
      delete require.cache[revisionPath]
      if (cached) require.cache[revisionPath] = cached
      await isolated.close()
    }
  })

  it('serializes concurrent saves and leaves a valid revision chain', async () => {
    const note = await Note.create({ id: '22222222-2222-4222-8222-222222222222', content: 'one', authorship: [] })
    const save = () => new Promise((resolve, reject) => Revision.saveNoteRevision(note, (err, result) => {
      if (err) reject(err)
      else resolve(result)
    }))
    await Promise.all([save(), save()])
    assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
    const saved = await Note.findByPk(note.id)
    assert(saved.savedAt)
  })
})
