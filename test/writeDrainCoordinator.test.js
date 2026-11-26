/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { WriteDrainCoordinator } = require('../lib/writeDrainCoordinator')

function setup () {
  const gate = new WriteDrainGate()
  const calls = []
  const dirty = {
    waitForInFlight: async () => { calls.push('dirty-wait') },
    flushDirtyNotes: async () => { calls.push('dirty-flush') },
    getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 })
  }
  const revision = {
    waitForInFlight: async () => { calls.push('revision-wait') },
    flushRevisions: async () => { calls.push('revision-flush') },
    getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
  }
  return { gate, dirty, revision, calls, coordinator: new WriteDrainCoordinator(gate, dirty, revision) }
}

describe('WriteDrainCoordinator', () => {
  it('verifies durable queues before dirty and revision flush', async () => {
    const { gate, dirty, revision, calls } = setup()
    const coordinator = new WriteDrainCoordinator(gate, dirty, revision, 100, null, async () => { calls.push('durable-wait') })
    await coordinator.drain('g1')
    assert.deepStrictEqual(calls, ['durable-wait', 'dirty-wait', 'revision-wait', 'dirty-flush', 'revision-flush'])
  })

  it('verifies checkpoint convergence after dirty flush and before revision flush', async () => {
    const { gate, dirty, revision, calls } = setup()
    const coordinator = new WriteDrainCoordinator(gate, dirty, revision, 100, null, null, async () => { calls.push('checkpoint') })
    await coordinator.drain('g1')
    assert.deepStrictEqual(calls, ['dirty-wait', 'revision-wait', 'dirty-flush', 'checkpoint', 'revision-flush'])
  })

  it('blocks freeze and revision flush on checkpoint mismatch', async () => {
    const { gate, dirty, revision, calls } = setup()
    const coordinator = new WriteDrainCoordinator(gate, dirty, revision, 100, null, null, async () => { throw new Error('checkpoint mismatch') })
    await assert.rejects(coordinator.drain('g1'), /checkpoint mismatch/)
    assert.strictEqual(gate.status().phase, 'draining')
    assert.ok(!calls.includes('revision-flush'))
  })

  it('fails closed on a poisoned durable queue', async () => {
    const { gate, dirty, revision, calls } = setup()
    const coordinator = new WriteDrainCoordinator(gate, dirty, revision, 100, null, async () => { throw new Error('durable OT queue not safely drained') })
    await assert.rejects(coordinator.drain('g1'), /durable OT queue not safely drained/)
    assert.strictEqual(gate.status().phase, 'draining')
    assert.ok(gate.status().persistenceErrors > 0)
    assert.deepStrictEqual(calls, [])
  })

  it('times out a stalled durable queue and refuses freeze', async () => {
    const { gate, dirty, revision } = setup()
    const coordinator = new WriteDrainCoordinator(gate, dirty, revision, 15, null, () => new Promise(() => {}))
    await assert.rejects(coordinator.drain('g1'), /durable OT queue wait timed out/)
    assert.strictEqual(gate.status().phase, 'draining')
    assert.ok(gate.status().persistenceErrors > 0)
  })
  it('restarts periodic writers only after a successful frozen resume', async () => {
    const { dirty, revision, coordinator, calls } = setup()
    dirty.stop = () => { calls.push('dirty-stop') }
    revision.stop = () => { calls.push('revision-stop') }
    dirty.start = () => { calls.push('dirty-start') }
    revision.start = () => { calls.push('revision-start') }
    assert.throws(() => coordinator.resume('g1'), /requires matching frozen/)
    await coordinator.drain('g1')
    assert.strictEqual(coordinator.resume('g1').phase, 'resumed')
    assert.deepStrictEqual(calls.slice(-2), ['dirty-start', 'revision-start'])
  })

  it('times out a stalled background wait and keeps the gate draining', async () => {
    const { gate, dirty, revision } = setup()
    dirty.waitForInFlight = () => new Promise(() => {})
    const coordinator = new WriteDrainCoordinator(gate, dirty, revision, 15)
    await assert.rejects(coordinator.drain('g1'), /dirty note wait timed out/)
    assert.strictEqual(gate.status().phase, 'draining')
    assert.ok(gate.status().persistenceErrors > 0)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })

  it('times out a stalled revision flush and keeps the gate draining', async () => {
    const { gate, dirty, revision } = setup()
    revision.flushRevisions = () => new Promise(() => {})
    const coordinator = new WriteDrainCoordinator(gate, dirty, revision, 15)
    await assert.rejects(coordinator.drain('g1'), /revision flush timed out/)
    assert.strictEqual(gate.status().phase, 'draining')
    assert.ok(gate.status().persistenceErrors > 0)
  })

  it('stops periodic writers before awaiting admitted operations', async () => {
    const { gate, dirty, revision, coordinator, calls } = setup()
    dirty.stop = () => { calls.push('dirty-stop') }
    revision.stop = () => { calls.push('revision-stop') }
    let finish
    gate.run(() => new Promise(resolve => { finish = resolve }))
    const draining = coordinator.drain('g1')
    assert.deepStrictEqual(calls, ['dirty-stop', 'revision-stop'])
    finish()
    await draining
    assert.deepStrictEqual(calls, ['dirty-stop', 'revision-stop', 'dirty-wait', 'revision-wait', 'dirty-flush', 'revision-flush'])
  })

  it('waits for admitted writes before flushing dirty notes and freezing', async () => {
    const { gate, coordinator, calls } = setup()
    let finish
    const write = gate.run(() => new Promise(resolve => { finish = resolve }))
    const draining = coordinator.drain('g1')
    assert.strictEqual(gate.status().phase, 'draining')
    assert.deepStrictEqual(calls, [])
    finish()
    await write
    const status = await draining
    assert.strictEqual(status.gate.phase, 'frozen')
    assert.deepStrictEqual(calls, ['dirty-wait', 'revision-wait', 'dirty-flush', 'revision-flush'])
  })

  it('fails closed when dirty note flush fails', async () => {
    const { gate, dirty, coordinator } = setup()
    dirty.flushDirtyNotes = async () => { throw new Error('db failed') }
    await assert.rejects(coordinator.drain('g1'), /db failed/)
    assert.strictEqual(gate.status().phase, 'draining')
    await assert.rejects(gate.run(async () => {}), /drain active/)
  })

  it('rejects freeze when revision persistence has failed', async () => {
    const { gate, revision, coordinator } = setup()
    revision.getDrainStatus = () => ({ activeRevisionWrites: 0, persistenceErrors: 1 })
    await assert.rejects(coordinator.drain('g1'), /background writes not safely drained/)
    assert.strictEqual(gate.status().phase, 'draining')
  })
})
