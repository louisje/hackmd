/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const mock = require('mock-require')

const describePostgres = process.env.HACKMD_TEST_HISTORY_POSTGRES_URL ? describe : describe.skip

describePostgres('history PostgreSQL integration (isolated database only)', function () {
  this.timeout(15000)
  let sequelize
  let User
  let history

  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_HISTORY_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_history_test') {
      throw new Error('History integration requires localhost/hackmd_history_test (disposable DB)')
    }
    sequelize = new Sequelize(process.env.HACKMD_TEST_HISTORY_POSTGRES_URL, {
      logging: false, pool: { max: 5, min: 0 }
    })
    User = sequelize.define('User', {
      id: { type: Sequelize.UUID, primaryKey: true },
      history: Sequelize.TEXT
    })
    // Isolated disposable database only: sync({ force: true }) drops tables.
    await sequelize.sync({ force: true })
    mock('../lib/models', {
      sequelize,
      User,
      Note: { parseNoteInfo: doc => ({ title: doc, tags: [] }) }
    })
    delete require.cache[require.resolve('../lib/history')]
    history = require('../lib/history')
  })

  after(async () => {
    mock.stopAll()
    delete require.cache[require.resolve('../lib/history')]
    if (sequelize) await sequelize.close()
  })

  it('preserves different notes under concurrent updates to one user', async () => {
    const id = '55555555-5555-4555-8555-555555555555'
    await User.create({ id, history: '[]' })
    await Promise.all([
      history.updateHistory(id, 'note-a', 'first'),
      history.updateHistory(id, 'note-b', 'second')
    ])
    const user = await User.findByPk(id)
    const entries = JSON.parse(user.history)
    assert.strictEqual(entries.length, 2)
    assert.deepStrictEqual(entries.map(entry => entry.id).sort(), ['note-a', 'note-b'])
  })

  it('serializes full history replacement behind a held User row lock', async () => {
    const id = '77777777-7777-4777-8777-777777777777'
    await User.create({ id, history: '[{"id":"old"}]' })
    const holder = await sequelize.transaction()
    try {
      await User.findByPk(id, { transaction: holder, lock: holder.LOCK.UPDATE })
      let finished = false
      const pending = new Promise((resolve, reject) => {
        const req = {
          isAuthenticated: () => true,
          user: { id },
          params: {},
          body: { history: JSON.stringify([{ id: 'replacement', text: 'new' }]) }
        }
        const res = { end: () => { finished = true; resolve() } }
        // An unexpected error must fail the test instead of hanging.
        const timer = setTimeout(() => reject(new Error('full history replacement failed')), 5000)
        res.end = () => { clearTimeout(timer); finished = true; resolve() }
        history.historyPost(req, res)
      })
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await sequelize.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()")
        if (rows[0].waiting > 0) {
          blocked = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(blocked, 'full history replacement did not wait for User row lock')
      assert.strictEqual(finished, false)
      await holder.commit()
      await pending
      assert.deepStrictEqual(JSON.parse((await User.findByPk(id)).history).map(item => item.id), ['replacement'])
    } finally {
      if (!holder.finished) await holder.rollback()
    }
  })

  it('waits on a held User row lock before updating history', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    await User.create({ id, history: '[]' })
    const holder = await sequelize.transaction()
    try {
      await User.findByPk(id, { transaction: holder, lock: holder.LOCK.UPDATE })
      let finished = false
      const pending = history.updateHistory(id, 'note-c', 'third').then(() => { finished = true })
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await sequelize.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()")
        if (rows[0].waiting > 0) {
          blocked = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(blocked, 'history transaction did not wait for User row lock')
      assert.strictEqual(finished, false)
      await holder.commit()
      await pending
      assert.strictEqual(JSON.parse((await User.findByPk(id)).history)[0].id, 'note-c')
    } finally {
      if (!holder.finished) await holder.rollback()
    }
  })
})
