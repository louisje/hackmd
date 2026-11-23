/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { instrumentSessionEpochFence } = require('../lib/writeFenceSessionStore')

describe('Session durable epoch transaction adapter (opt-in)', () => {
  function setup () {
    const transactions = []
    const writes = []
    const records = new Map()
    const writer = {
      run: async operation => {
        const transaction = { id: transactions.length + 1, LOCK: { UPDATE: 'UPDATE' } }
        transactions.push(transaction)
        return operation(transaction)
      }
    }
    const model = {
      async findOrCreate (options) {
        writes.push(['findOrCreate', options.transaction])
        let record = records.get(options.where.sid)
        if (!record) {
          record = {
            values: { ...options.defaults },
            get (key) { return this.values[key] },
            async update (values, opts) {
              writes.push(['update', opts.transaction])
              Object.assign(this.values, values)
            }
          }
          records.set(options.where.sid, record)
        }
        return [record]
      },
      async findOne (options) {
        writes.push(['findOne', options.transaction])
        assert.strictEqual(options.lock, options.transaction.LOCK.UPDATE)
        return records.get(options.where.sid)
      },
      async update (values, options) {
        writes.push(['touch', options.transaction])
        return [1]
      },
      async destroy (options) {
        writes.push(['destroy', options.transaction])
        return 1
      }
    }
    const store = {
      sessionModel: model,
      options: {},
      expiration: () => new Date('2030-01-01T00:00:00Z')
    }
    instrumentSessionEpochFence(store, writer)
    return { store, writer, transactions, writes, records }
  }

  it('runs create, update, touch, destroy and expiry cleanup under the writer transaction', async () => {
    const { store, transactions, writes, records } = setup()
    await store.set('s1', { value: 1 })
    await store.set('s1', { value: 2 })
    await store.touch('s1', { value: 2 })
    await store.destroy('s1')
    await store.clearExpiredSessions()
    assert.strictEqual(records.get('s1').values.data, '{"value":2}')
    assert.deepStrictEqual(writes.map(x => x[0]), [
      'findOrCreate', 'findOne', 'findOrCreate', 'findOne', 'update', 'touch', 'destroy', 'destroy'
    ])
    assert.deepStrictEqual(writes.map(x => x[1]), [
      transactions[0], transactions[0], transactions[1], transactions[1], transactions[1],
      transactions[2], transactions[3], transactions[4]
    ])
  })

  it('delivers the committed result to callback and rejects without calling the model on fence failure', async () => {
    const { store, writes } = setup()
    let callbackResult
    const created = await store.set('callback-session', { value: 1 }, (err, result) => {
      assert.ifError(err)
      callbackResult = result
    })
    assert.strictEqual(callbackResult, created)
    assert.strictEqual(writes.length, 2)
  })

  it('serializes concurrent set updates through the supplied transaction', async () => {
    const { store, transactions, writes, records } = setup()
    await Promise.all([
      store.set('same-session', { value: 'a' }),
      store.set('same-session', { value: 'b' })
    ])
    assert.strictEqual(records.size, 1)
    assert.strictEqual(transactions.length, 2)
    assert.strictEqual(writes.filter(x => x[0] === 'findOrCreate').length, 2)
  })

  it('stops expiration timer and records durable cleanup rejection', async () => {
    const { store } = setup()
    let stopCount = 0
    let observed
    store.options.checkExpirationInterval = 5
    store.options.onExpiryCleanupError = err => { observed = err }
    store.stopExpiringSessions = function () {
      stopCount++
      if (this._expirationInterval) clearInterval(this._expirationInterval)
      this._expirationInterval = null
    }
    store.startExpiringSessions = () => { throw new Error('upstream timer must be replaced') }
    const failing = new Error('cleanup epoch closed')
    const guarded = instrumentSessionEpochFence(store, {
      run: () => Promise.reject(failing)
    })
    // The existing adapter can be instrumented again in this isolated test.
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.strictEqual(guarded.lastExpiryCleanupError, failing)
    assert.strictEqual(observed, failing)
    assert.strictEqual(guarded._expirationInterval, null)
    assert(stopCount >= 2)
  })

  it('does not overlap scheduled expiry cleanup while a previous transaction is pending', async () => {
    const { store } = setup()
    let release
    let started
    let calls = 0
    const waiting = new Promise(resolve => { release = resolve })
    const entered = new Promise(resolve => { started = resolve })
    store.options.checkExpirationInterval = 5
    store.stopExpiringSessions = function () {
      if (this._expirationInterval) clearInterval(this._expirationInterval)
      this._expirationInterval = null
    }
    store.startExpiringSessions = () => {}
    instrumentSessionEpochFence(store, {
      run: async operation => {
        calls++
        started()
        await waiting
        return operation({ LOCK: { UPDATE: 'UPDATE' } })
      }
    })
    try {
      await entered
      await new Promise(resolve => setTimeout(resolve, 35))
      assert.strictEqual(calls, 1)
      release()
      await new Promise(resolve => setTimeout(resolve, 20))
      assert(calls >= 2)
    } finally {
      release()
      store.stopExpiringSessions()
    }
  })

  it('invokes callback once when durable transaction rejects after its operation', async () => {
    const { store, writer, writes } = setup()
    const failing = new Error('commit failed')
    const originalRun = writer.run
    writer.run = async operation => {
      await originalRun(operation)
      throw failing
    }
    const callbacks = []
    await assert.rejects(store.set('commit-error', {}, err => { callbacks.push(err) }), /commit failed/)
    assert.deepStrictEqual(callbacks, [failing])
    assert.strictEqual(writes.length, 2)
  })

  it('does not turn a callback exception into an unhandled Promise rejection', async () => {
    const { store } = setup()
    const result = await store.set('throwing-callback', {}, () => {
      throw new Error('consumer callback failed')
    })
    assert(result)
  })

  it('reports synchronous writer admission errors through callback and Promise', async () => {
    const { store, writes } = setup()
    const rejected = instrumentSessionEpochFence({
      sessionModel: store.sessionModel,
      options: store.options,
      expiration: store.expiration
    }, { run: () => { throw new Error('startup unverified') } })
    let received
    await assert.rejects(rejected.set('sync-error', {}, err => { received = err }), /startup unverified/)
    assert.match(received.message, /startup unverified/)
    assert.strictEqual(writes.length, 0)
  })

  it('respects disableTouch without modifying the Session model', async () => {
    const { store, writes } = setup()
    store.options.disableTouch = true
    let called = false
    await store.touch('disabled', {}, err => {
      assert.ifError(err)
      called = true
    })
    assert.strictEqual(called, true)
    assert.deepStrictEqual(writes, [])
  })

  it('persists extended Session defaults and updates changed custom fields', async () => {
    const { store, writes, records } = setup()
    store.options.extendDefaultFields = (defaults, data) => ({
      ...defaults,
      tenant: data.tenant
    })
    await store.set('extended', { tenant: 'a' })
    await store.set('extended', { tenant: 'b' })
    assert.strictEqual(records.get('extended').values.tenant, 'b')
    assert.strictEqual(writes.filter(([name]) => name === 'update').length, 1)
  })

  it('does not acknowledge a callback until the durable transaction resolves', async () => {
    const { store, writer } = setup()
    let release
    const waiting = new Promise(resolve => { release = resolve })
    const originalRun = writer.run
    writer.run = async operation => {
      const result = await originalRun(operation)
      await waiting
      return result
    }
    let called = false
    const pending = store.set('delayed', {}, err => {
      assert.ifError(err)
      called = true
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(called, false)
    release()
    await pending
    assert.strictEqual(called, true)
  })

  it('does not write when durable admission rejects and reports errors to callback', async () => {
    const { store, writes } = setup()
    let received
    const failing = new Error('epoch closed')
    // Adapter must never bypass the runtime, including callback callers.
    const rejected = instrumentSessionEpochFence({
      sessionModel: store.sessionModel,
      options: store.options,
      expiration: store.expiration
    }, { run: () => Promise.reject(failing) })
    await assert.rejects(rejected.set('s2', {}, err => { received = err }), /epoch closed/)
    assert.strictEqual(received, failing)
    assert.strictEqual(writes.length, 0)
  })
})
