/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { createFencedAuthorWriter } = require('../lib/writeFenceAuthor')
const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
const { WriteFenceStore } = require('../lib/writeFenceStore')
const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')

const describePostgres = process.env.HACKMD_TEST_SESSION_POSTGRES_URL ? describe : describe.skip

describePostgres('Author durable epoch PostgreSQL integration (disposable database only)', function () {
  this.timeout(15000)
  let db
  let Author
  let writer

  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_SESSION_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_session_test') {
      throw new Error('Author integration requires localhost/hackmd_session_test (disposable DB)')
    }
    db = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, {
      logging: false, pool: { max: 5, min: 0 }
    })
    Author = db.define('EpochTestAuthor', {
      noteId: { type: Sequelize.STRING, allowNull: false },
      userId: { type: Sequelize.STRING, allowNull: false },
      color: Sequelize.STRING
    }, { indexes: [{ unique: true, fields: ['noteId', 'userId'] }] })
    await Author.sync({ force: true })
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await db.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 10, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=10, phase='open', generation=NULL")
    writer = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await writer.verify()
  })

  after(async () => {
    if (db) await db.close()
  })

  it('commits one Author row and rejects new writes after draining', async () => {
    const create = createFencedAuthorWriter(Author, writer)
    const first = await create('n1', 'u1', '#123')
    const second = await create('n1', 'u1', '#456')
    assert.strictEqual(first.id, second.id)
    assert.strictEqual(await Author.count({ where: { noteId: 'n1', userId: 'u1' } }), 1)
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=11, phase='draining', generation='author' WHERE id=1")
    await assert.rejects(create('n2', 'u2', '#789'), /fence closed|epoch changed/)
    assert.strictEqual(await Author.count({ where: { noteId: 'n2' } }), 0)
  })

  it('makes the controller wait for an admitted Author transaction', async () => {
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=12, phase='open', generation=NULL WHERE id=1")
    await writer.verify()
    const create = createFencedAuthorWriter(Author, writer)
    let release
    let entered
    const waiting = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const hook = async (author, options) => {
      if (author.noteId === 'n-lock') {
        assert(options.transaction)
        entered()
        await waiting
      }
    }
    Author.addHook('beforeCreate', 'authorFenceHold', hook)
    let pending
    let transition
    try {
      pending = create('n-lock', 'u-lock', '#abc')
      await started
      transition = db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=13, phase='draining', generation='author-lock' WHERE id=1")
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")
        if (rows[0].n >= 1) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(blocked, 'controller must wait for Author writer fence lock')
      release()
      await pending
      await transition
      assert.strictEqual(await Author.count({ where: { noteId: 'n-lock' } }), 1)
      await assert.rejects(create('n-after', 'u-after', '#abc'), /fence closed|epoch changed/)
    } finally {
      release()
      if (pending) await pending.catch(() => {})
      if (transition) await transition.catch(() => {})
      Author.removeHook('beforeCreate', 'authorFenceHold')
    }
  })
})
