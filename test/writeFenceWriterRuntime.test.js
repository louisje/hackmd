/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')

function fixture () {
  let record = { phase: 'open', epoch: 4, generation: null }
  const tx = { id: 'transaction' }
  let calls = 0
  const store = { read: async () => ({ record, revision: 1 }) }
  const db = {
    getDialect: () => 'postgres',
    query: async (sql, options) => {
      assert.match(sql, /FOR SHARE/)
      assert.strictEqual(options.transaction, tx)
      calls++
      return [[{ epoch: String(record.epoch), phase: record.phase }]]
    },
    transaction: async callback => callback(tx)
  }
  return {
    runtime: new WriteFenceWriterRuntime(store, db),
    tx,
    setRecord: next => { record = next },
    calls: () => calls
  }
}

describe('writer-side epoch runtime prototype', () => {
  it('blocks until verified and uses transaction lock on every write', async () => {
    const f = fixture()
    await assert.rejects(f.runtime.run(async () => 'unsafe'), /not verified/)
    await f.runtime.verify()
    const result = await f.runtime.run(async transaction => {
      assert.strictEqual(transaction, f.tx)
      return 'ok'
    })
    assert.strictEqual(result, 'ok')
    assert.strictEqual(f.calls(), 1)
  })

  it('rejects stale epoch after persistent fence changes', async () => {
    const f = fixture()
    await f.runtime.verify()
    f.setRecord({ phase: 'draining', epoch: 5, generation: 'g5' })
    let ran = false
    await assert.rejects(f.runtime.run(async () => { ran = true }), /closed or epoch changed/)
    assert.strictEqual(ran, false)
  })

  it('blocks after explicit shutdown and rejects late callback', async () => {
    const f = fixture()
    await f.runtime.verify()
    f.runtime.block()
    await assert.rejects(f.runtime.run(async () => {}), /not verified/)
    const g = fixture()
    await g.runtime.verify()
    let release
    g.runtime.writer.run = async (epoch, operation) => {
      await new Promise(resolve => { release = resolve })
      return operation(g.tx)
    }
    const pending = g.runtime.run(async () => 'unsafe')
    g.runtime.block()
    release()
    await assert.rejects(pending, /interrupted/)
  })

  it('invalidates cached epoch after failed transaction fence check', async () => {
    const f = fixture()
    await f.runtime.verify()
    f.setRecord({ phase: 'draining', epoch: 5, generation: 'g5' })
    await assert.rejects(f.runtime.run(async () => {}), /closed or epoch changed/)
    assert.strictEqual(f.runtime.status().phase, 'blocked')
    await assert.rejects(f.runtime.run(async () => {}), /not verified/)
  })

  it('invalidates cached epoch after existing transaction verification fails', async () => {
    const f = fixture()
    await f.runtime.verify()
    f.setRecord({ phase: 'frozen', epoch: 4, generation: 'g1' })
    await assert.rejects(f.runtime.verifyTransaction(f.tx), /closed or epoch changed/)
    assert.strictEqual(f.runtime.status().phase, 'blocked')
  })

  it('does not let an old failed write invalidate newer verification', async () => {
    const f = fixture()
    await f.runtime.verify()
    let rejectOld
    f.runtime.writer.run = async () => new Promise((resolve, reject) => { rejectOld = reject })
    const pending = f.runtime.run(async () => {})
    await f.runtime.verify()
    rejectOld(new Error('old operation failed'))
    await assert.rejects(pending, /old operation failed/)
    assert.strictEqual(f.runtime.status().phase, 'verified')
  })

  it('rejects a write when locally blocked while its callback is pending', async () => {
    const f = fixture()
    await f.runtime.verify()
    let finish
    let entered
    const enteredPromise = new Promise(resolve => { entered = resolve })
    const pending = f.runtime.run(async () => {
      entered()
      await new Promise(resolve => { finish = resolve })
      return 'should roll back'
    })
    await enteredPromise
    f.runtime.block()
    finish()
    await assert.rejects(pending, /interrupted before commit/)
    assert.strictEqual(f.runtime.status().phase, 'blocked')
  })

  it('rejects a pending write after a newer successful verification', async () => {
    const f = fixture()
    await f.runtime.verify()
    let finish
    let entered
    const enteredPromise = new Promise(resolve => { entered = resolve })
    const pending = f.runtime.run(async () => {
      entered()
      await new Promise(resolve => { finish = resolve })
    })
    await enteredPromise
    await f.runtime.verify()
    finish()
    await assert.rejects(pending, /interrupted before commit/)
    assert.strictEqual(f.runtime.status().phase, 'verified')
  })

  it('rolls back rather than committing when a callback is interrupted', async () => {
    const f = fixture()
    await f.runtime.verify()
    let committed = false
    let rolledBack = false
    let entered
    let finish
    const enteredPromise = new Promise(resolve => { entered = resolve })
    f.runtime.writer.sequelize.transaction = async callback => {
      try {
        const result = await callback(f.tx)
        committed = true
        return result
      } catch (err) {
        rolledBack = true
        throw err
      }
    }
    const pending = f.runtime.run(async () => {
      entered()
      await new Promise(resolve => { finish = resolve })
    })
    await enteredPromise
    f.runtime.block()
    finish()
    await assert.rejects(pending, /interrupted before commit/)
    assert.strictEqual(committed, false)
    assert.strictEqual(rolledBack, true)
  })

  it('supports existing transactions and fails closed after re-verification', async () => {
    const f = fixture()
    await f.runtime.verify()
    assert.strictEqual(await f.runtime.verifyTransaction(f.tx), 4)
    f.setRecord({ phase: 'frozen', epoch: 5, generation: 'g5' })
    await assert.rejects(f.runtime.verify(), /not open/)
    await assert.rejects(f.runtime.verifyTransaction(f.tx), /not verified/)
  })
})
