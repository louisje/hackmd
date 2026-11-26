/* eslint-env mocha */
'use strict'
const assert = require('assert')
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { finishShutdown } = require('../lib/writeFenceShutdown')
describe('durable shutdown', () => {
  function setup () {
    const gate = new WriteDrainGate()
    const events = []
    const job = name => ({
      waitForInFlight: async () => events.push(name + ':wait'),
      flushDirtyNotes: async () => events.push(name + ':flush'),
      flushRevisions: async () => events.push(name + ':flush'),
      getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0, activeRevisionWrites: 0, persistenceErrors: 0 })
    })
    return { gate, events, dirtyJob: job('dirty'), revisionJob: job('revision'), retire: async () => events.push('retire') }
  }
  it('waits for admitted work and flushes before retiring', async () => {
    const ctx = setup()
    let done
    const work = ctx.gate.run(() => new Promise(resolve => { done = resolve }))
    ctx.gate.begin('shutdown')
    const pending = finishShutdown(ctx)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepStrictEqual(ctx.events, [])
    done()
    await work
    await pending
    assert.deepStrictEqual(ctx.events, ['dirty:wait', 'revision:wait', 'dirty:flush', 'revision:flush', 'retire'])
  })
  it('verifies durable queues and checkpoints before retirement', async () => {
    const ctx = setup()
    ctx.gate.begin('shutdown')
    await finishShutdown({ ...ctx, waitForDurableQueues: async () => ctx.events.push('queue'), verifyDurableCheckpoints: async () => ctx.events.push('checkpoint') })
    assert.deepStrictEqual(ctx.events, ['queue', 'dirty:wait', 'revision:wait', 'dirty:flush', 'checkpoint', 'revision:flush', 'retire'])
  })
  it('never retires when durable checkpoint verification fails', async () => {
    const ctx = setup()
    ctx.gate.begin('shutdown')
    await assert.rejects(finishShutdown({ ...ctx, verifyDurableCheckpoints: async () => { throw new Error('checkpoint mismatch') } }), /checkpoint mismatch/)
    assert(!ctx.events.includes('retire'))
  })
  it('never retires after unresolved failure or a distributed drain', async () => {
    for (const generation of ['shutdown', 'snapshot']) {
      const ctx = setup()
      ctx.gate.begin(generation)
      if (generation === 'shutdown') ctx.gate.markUnresolved('author:a')
      await assert.rejects(finishShutdown(ctx), /unresolved/)
      assert(!ctx.events.includes('retire'))
    }
  })
  it('does not retire when a delayed flush finishes after timeout', async () => {
    const ctx = setup()
    ctx.gate.begin('shutdown')
    let done
    ctx.dirtyJob.flushDirtyNotes = () => new Promise(resolve => { done = resolve })
    await assert.rejects(finishShutdown({ ...ctx, timeoutMs: 20 }), /timed out/)
    done()
    await new Promise(resolve => setImmediate(resolve))
    assert(!ctx.events.includes('retire'))
  })
})
