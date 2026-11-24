/* eslint-env mocha */
'use strict'
const assert = require('assert')
const { createDrainScope } = require('../lib/writeFenceDrainScope')

describe('explicit drain persistence scope', () => {
  function setup () {
    const events = []
    let draining = true
    const writer = {
      sequelize: { transaction: async fn => {
        try { const result = await fn('tx'); events.push('commit'); return result } catch (err) { events.push('rollback'); throw err }
      } },
      verifyDrainTransaction: async (epoch, generation, tx) => events.push([epoch, generation, tx])
    }
    return { events, scope: createDrainScope(writer, 2, 'g', generation => draining && generation === 'g'), stop: () => { draining = false } }
  }
  it('passes exact identity and transaction, then rejects escaped capability', async () => {
    const { scope, events } = setup()
    assert.strictEqual(await scope.run(async tx => tx), 'tx')
    await scope.finish()
    await assert.rejects(scope.run(() => assert.fail()), /inactive/)
    assert.deepStrictEqual(events, [[2, 'g', 'tx'], 'commit'])
  })
  it('rolls back when local drain is revoked during operation', async () => {
    const { scope, events, stop } = setup()
    await assert.rejects(scope.run(async () => stop()), /inactive/)
    await assert.rejects(scope.finish(), /inactive/)
    assert.deepStrictEqual(events, [[2, 'g', 'tx'], 'rollback'])
  })
  it('finish rejects outstanding unawaited work and waits for rollback', async () => {
    const { scope, events } = setup()
    let entered, release
    const ready = new Promise(resolve => { entered = resolve })
    const wait = new Promise(resolve => { release = resolve })
    const task = scope.run(async () => { entered(); await wait })
    await ready
    const finish = scope.finish()
    release()
    await assert.rejects(task, /inactive/)
    await assert.rejects(finish, /inactive/)
    assert.deepStrictEqual(events, [[2, 'g', 'tx'], 'rollback'])
  })
})
