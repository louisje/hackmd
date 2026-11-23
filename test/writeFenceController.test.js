/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceController } = require('../lib/writeFenceController')
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { createWriteDrainRuntime } = require('../lib/writeDrainRuntime')

function node (podUID) {
  const gate = new WriteDrainGate()
  const dirty = {
    stop: () => {},
    start: () => {},
    waitForInFlight: async () => {},
    flushDirtyNotes: async () => {},
    getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 })
  }
  const revision = {
    stop: () => {},
    start: () => {},
    waitForInFlight: async () => {},
    flushRevisions: async () => {},
    getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
  }
  return { podUID,
    processBootID: podUID + '-boot',
    gate,
    dirty,
    revision,
    runtime: createWriteDrainRuntime({ updateDirtyNoteJob: dirty, saveRevisionJob: revision }, gate, 30) }
}

describe('write fence in-memory controller simulation', () => {
  it('drains two nodes, rejects concurrent attempts and resumes', async () => {
    const a = node('a')
    const b = node('b')
    let release
    a.gate.run(() => new Promise(resolve => { release = resolve }))
    const controller = new WriteFenceController([a, b])
    const pending = controller.drain('g1')
    await assert.rejects(controller.drain('g2'), /invalid drain/)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(controller.status().state, 'draining')
    release()
    const frozen = await pending
    assert.strictEqual(frozen.simulationOnly, true)
    assert.strictEqual(frozen.acks.length, 2)
    assert.strictEqual(controller.status().state, 'frozen')
    assert.strictEqual(controller.resume('g1').state, 'idle')
    assert.strictEqual(a.gate.status().phase, 'resumed')
    assert.strictEqual(b.gate.status().phase, 'resumed')
  })

  it('fails closed when one node cannot flush', async () => {
    const a = node('a')
    const b = node('b')
    b.dirty.flushDirtyNotes = async () => { throw new Error('disk failed') }
    const controller = new WriteFenceController([a, b])
    await assert.rejects(controller.drain('g1'), /manual reconciliation/)
    assert.strictEqual(controller.status().state, 'failed')
    assert.strictEqual(a.gate.status().phase, 'frozen')
    assert.strictEqual(b.gate.status().phase, 'draining')
    assert.throws(() => controller.resume('g1'), /invalid distributed resume/)
  })

  it('rejects a changed boot identity during drain', async () => {
    const a = node('a')
    const b = node('b')
    const controller = new WriteFenceController([a, b])
    const pending = controller.drain('g1')
    b.processBootID = 'restarted'
    await assert.rejects(pending, /manual reconciliation/)
    assert.strictEqual(controller.status().state, 'failed')
  })

  it('preflights all nodes before opening any write admission', async () => {
    const a = node('a')
    const b = node('b')
    const controller = new WriteFenceController([a, b])
    await controller.drain('g1')
    b.runtime.prepareResume = () => { throw new Error('boot identity changed') }
    assert.throws(() => controller.resume('g1'), /boot identity changed/)
    assert.strictEqual(a.gate.status().phase, 'frozen')
    assert.strictEqual(b.gate.status().phase, 'frozen')
    assert.strictEqual(controller.status().state, 'failed')
  })

  it('refuses resume if a Pod restarted after frozen ACK', async () => {
    const a = node('a')
    const b = node('b')
    const controller = new WriteFenceController([a, b])
    await controller.drain('g1')
    b.processBootID = 'new-boot'
    assert.throws(() => controller.resume('g1'), /membership changed/)
    assert.strictEqual(a.gate.status().phase, 'frozen')
    assert.strictEqual(controller.status().state, 'failed')
  })

  it('rejects a partial resume', async () => {
    const a = node('a')
    const b = node('b')
    const controller = new WriteFenceController([a, b])
    await controller.drain('g1')
    b.runtime.resume = () => { throw new Error('node gone') }
    assert.throws(() => controller.resume('g1'), /node gone/)
    assert.strictEqual(controller.status().state, 'failed')
  })
})
