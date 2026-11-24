/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const mock = require('mock-require')
const { WriteDrainGate } = require('../lib/writeDrainGate')

describe('history write tracking', () => {
  beforeEach(() => {
    delete require.cache[require.resolve('../lib/history')]
  })

  afterEach(() => {
    mock.stopAll()
    delete require.cache[require.resolve('../lib/history')]
  })

  it('returns a promise that covers the database update', async () => {
    const state = { finish: null }
    mock('../lib/models', {
      sequelize: { transaction: callback => {
        const transaction = { LOCK: { UPDATE: 'UPDATE' } }
        return callback(transaction)
      } },
      User: {
        findOne: async () => ({ id: 'u1', history: null, update: () => new Promise(resolve => { state.finish = resolve }) })
      },
      Note: { parseNoteInfo: () => ({ title: 'test', tags: [] }) }
    })
    const history = require('../lib/history')
    const gate = new WriteDrainGate()
    const task = gate.run(() => history.updateHistory('u1', 'n1', '# test'))
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    for (let i = 0; i < 20 && !state.finish; i++) await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(typeof state.finish, 'function')
    state.finish([1])
    await task
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('verifies the opt-in persistent fence before any history mutation in the same transaction', async () => {
    const events = []
    const transaction = { LOCK: { UPDATE: 'UPDATE' } }
    mock('../lib/models', {
      sequelize: { transaction: async callback => callback(transaction) },
      User: { findOne: async options => {
        assert.strictEqual(options.transaction, transaction)
        events.push('read-user')
        return {
          id: 'u1',
          history: null,
          update: async (data, options) => {
            assert.strictEqual(options.transaction, transaction)
            events.push('write-user')
          }
        }
      } },
      Note: { parseNoteInfo: () => ({ title: 'test', tags: [] }) }
    })
    const history = require('../lib/history')
    history.setWriterFence({ verifyTransaction: async tx => {
      assert.strictEqual(tx, transaction)
      events.push('fence')
    } })
    await history.updateHistory('u1', 'n1', '# test')
    assert.deepStrictEqual(events, ['fence', 'read-user', 'write-user'])
  })

  it('fails closed on fence rejection before touching the User table', async () => {
    let accessed = false
    mock('../lib/models', {
      sequelize: { transaction: async operation => operation({ LOCK: { UPDATE: 'UPDATE' } }) },
      User: { findOne: async () => { accessed = true } },
      Note: { parseNoteInfo: () => ({ title: 'test', tags: [] }) }
    })
    const history = require('../lib/history')
    history.setWriterFence({ verifyTransaction: () => Promise.reject(new Error('fence closed')) })
    await assert.rejects(history.updateHistory('u1', 'n1', '# test'), /fence closed/)
    assert.strictEqual(accessed, false)
  })

  it('uses the explicit drain transaction for incremental history only', async () => {
    const tx = { LOCK: { UPDATE: 'UPDATE' } }
    let writes = 0
    mock('../lib/models', {
      sequelize: { transaction: async () => assert.fail('ordinary transaction') },
      User: { findOne: async options => {
        assert.strictEqual(options.transaction, tx)
        return { history: null,
          update: async (data, options) => {
            assert.strictEqual(options.transaction, tx)
            writes++
          } }
      } },
      Note: { parseNoteInfo: () => ({ title: 'test', tags: [] }) }
    })
    const history = require('../lib/history')
    await history.updateHistory('u1', 'n1', '# test', 1, operation => operation(tx))
    assert.strictEqual(writes, 1)
    await assert.rejects(history.updateHistory('u1', 'n1', '# test', 1, async () => { throw new Error('revoked') }), /revoked/)
    assert.strictEqual(writes, 1)
  })

  it('rejects if history database update fails', async () => {
    mock('../lib/models', {
      sequelize: { transaction: callback => {
        const transaction = { LOCK: { UPDATE: 'UPDATE' } }
        return callback(transaction)
      } },
      User: { findOne: async () => ({ id: 'u1', history: null, update: async () => { throw new Error('db failed') } }) },
      Note: { parseNoteInfo: () => ({ title: 'test', tags: [] }) }
    })
    const history = require('../lib/history')
    await assert.rejects(history.updateHistory('u1', 'n1', '# test'), /db failed/)
  })
})
