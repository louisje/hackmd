/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { createWriteDrainRuntime } = require('../lib/writeDrainRuntime')

function setup () {
  const calls = []
  const dirty = {
    stop: () => calls.push('dirty-stop'),
    start: () => calls.push('dirty-start'),
    waitForInFlight: async () => {},
    flushDirtyNotes: async () => {},
    getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 })
  }
  const revision = {
    stop: () => calls.push('revision-stop'),
    start: () => calls.push('revision-start'),
    waitForInFlight: async () => {},
    flushRevisions: async () => {},
    getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
  }
  const gate = new WriteDrainGate()
  const runtime = createWriteDrainRuntime({ updateDirtyNoteJob: dirty, saveRevisionJob: revision }, gate, 20)
  return { runtime, gate, calls, dirty }
}

describe('write drain process runtime', () => {
  it('drains, exposes status and resumes timers with matching generation', async () => {
    const { runtime, calls } = setup()
    assert.strictEqual(runtime.status().gate.phase, 'resumed')
    const frozen = await runtime.drain('g1')
    assert.strictEqual(frozen.gate.phase, 'frozen')
    assert.strictEqual(runtime.status().gate.generation, 'g1')
    assert.throws(() => runtime.resume('wrong'), /matching frozen generation/)
    assert.strictEqual(runtime.resume('g1').phase, 'resumed')
    assert.deepStrictEqual(calls.slice(-2), ['dirty-start', 'revision-start'])
  })

  it('refuses concurrent drains and premature resume', async () => {
    const { runtime, gate } = setup()
    let finish
    gate.run(() => new Promise(resolve => { finish = resolve }))
    const draining = runtime.drain('g1')
    await assert.rejects(runtime.drain('g2'), /already active/)
    assert.throws(() => runtime.resume('g1'), /not safely frozen/)
    finish()
    await draining
    runtime.resume('g1')
  })

  it('closes admission synchronously before durable verification and keeps it closed on failure', async () => {
    const { runtime, gate } = setup()
    runtime.beginDrain('g1')
    assert.strictEqual(gate.status().phase, 'draining')
    await assert.rejects(gate.run(async () => {}), /write drain active/)
    assert.throws(() => runtime.beginDrain('g1'), /already active/)
    const result = await runtime.drain('g1')
    assert.strictEqual(result.gate.phase, 'frozen')
  })

  it('supports consecutive preblocked drain generations after resume', async () => {
    const { runtime } = setup()
    for (const generation of ['g1', 'g2']) {
      runtime.beginDrain(generation)
      await runtime.drain(generation)
      assert.strictEqual(runtime.resume(generation).phase, 'resumed')
    }
  })

  it('does not resume after a failed background flush', async () => {
    const { runtime, dirty, gate } = setup()
    dirty.flushDirtyNotes = async () => { throw new Error('db down') }
    await assert.rejects(runtime.drain('g1'), /db down/)
    assert.strictEqual(gate.status().phase, 'draining')
    assert.throws(() => runtime.resume('g1'), /not safely frozen/)
  })

  it('retries the same generation after distributed readiness timeout without recording a persistence error', async () => {
    const calls = []
    let attempts = 0
    const gate = new WriteDrainGate()
    const dirty = {
      stop: () => {}, start: () => {}, waitForInFlight: async () => {}, flushDirtyNotes: async () => {},
      getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 })
    }
    const revision = {
      stop: () => {}, start: () => {}, waitForInFlight: async () => {}, flushRevisions: async () => {},
      getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
    }
    const runtime = createWriteDrainRuntime({
      updateDirtyNoteJob: dirty,
      saveRevisionJob: revision,
      waitForDrainReady: async () => {
        attempts++
        calls.push('ready-' + attempts)
        if (attempts === 1) throw new Error('distributed drain readiness timed out')
      }
    }, gate, 20)
    const scope = () => ({ revoke () {}, finish: async () => {} })
    await assert.rejects(runtime.drain('g1', scope()), /distributed drain readiness timed out/)
    assert.strictEqual(gate.status().phase, 'draining')
    assert.strictEqual(gate.status().persistenceErrors, 0)
    const result = await runtime.drain('g1', scope())
    assert.strictEqual(result.gate.phase, 'frozen')
    assert.deepStrictEqual(calls, ['ready-1', 'ready-2'])
  })
})
