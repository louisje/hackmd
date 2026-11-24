/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceDurableController } = require('../lib/writeFenceDurableController')
const { transitionFenceState } = require('../lib/writeFenceState')

function fixture (failure = false) {
  let record = { epoch: 0, phase: 'open', generation: null }
  let blocked = false
  const events = []
  const control = {
    status: () => ({ phase: blocked ? 'lost' : 'active' }),
    start: async () => record,
    store: { read: async () => ({ record }) },
    transition: async action => { record = transitionFenceState(record, action); events.push(action.type); return record },
    failClosed: () => { blocked = true }
  }
  const nodes = ['a', 'b'].map(id => ({
    podUID: 'pod-' + id,
    processBootID: 'boot-' + id,
    runtime: { drain: async (generation, epoch) => {
      if (failure && id === 'b') throw new Error('unavailable')
      return {
        generation,
        epoch,
        podUID: 'pod-' + id,
        processBootID: 'boot-' + id,
        phase: 'frozen',
        activeWrites: 0,
        persistenceErrors: 0,
        unresolvedErrors: [],
        dirty: { activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 },
        revision: { activeRevisionWrites: 0, persistenceErrors: 0 }
      }
    } }
  }))
  return { control, nodes, events, getRecord: () => record, isBlocked: () => blocked }
}

describe('durable fence controller prototype', () => {
  it('takes over a committed release using journal targets without repeating complete', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', generation: 'g1', epoch: 1 })
    await f.control.transition({ type: 'freeze', generation: 'g1', epoch: 1 })
    await f.control.transition({ type: 'release', generation: 'g1', epoch: 1 })
    await f.control.transition({ type: 'complete', generation: 'g1', epoch: 1 })
    const targets = f.nodes.map(({ podUID, processBootID }) => ({ podUID, processBootID }))
    f.control.store.adapter = { pendingRelease: async () => [{ generation: 'g1', epoch: 1, targets }] }
    const transition = f.control.transition
    f.control.transition = async action => {
      if (action.type !== 'finishResume') return transition(action)
      assert.strictEqual(action.acks.length, 2)
      f.events.push(action.type)
    }
    for (const node of f.nodes) node.runtime.resume = async (generation, epoch) => ({ generation, epoch, podUID: node.podUID, processBootID: node.processBootID, phase: 'resumed' })
    const membership = { atomicCompleteCAS: true, list: async () => f.nodes }
    const controller = new WriteFenceDurableController(f.control, f.nodes, membership)
    assert.strictEqual((await controller.recoverPendingRelease()).phase, 'resumed')
    assert.deepStrictEqual(f.events, ['begin', 'freeze', 'release', 'complete', 'finishResume'])
    const remaining = [f.nodes[1]]
    const remainingMembership = { atomicCompleteCAS: true, list: async () => remaining }
    f.control.transition = async action => {
      assert.strictEqual(action.type, 'finishResume')
      assert.strictEqual(action.acks.length, 1)
      assert.strictEqual(action.acks[0].podUID, remaining[0].podUID)
    }
    assert.strictEqual((await new WriteFenceDurableController(f.control, remaining, remainingMembership).recoverPendingRelease()).phase, 'resumed')
    f.nodes[0].processBootID = 'replacement'
    await assert.rejects(new WriteFenceDurableController(f.control, f.nodes, membership).recoverPendingRelease(), /membership mismatch/)
    assert(f.isBlocked())
  })

  it('requires an authoritative membership barrier before complete', async () => {
    const f = fixture()
    const membership = { list: async () => f.nodes }
    const controller = new WriteFenceDurableController(f.control, f.nodes, membership)
    await controller.drain('g1')
    await f.control.transition({ type: 'release', generation: 'g1', epoch: 1 })
    await assert.rejects(controller.completeRelease('g1', 1), /atomic membership barrier unavailable/)
    assert.strictEqual(f.getRecord().phase, 'releasing')
    let held = false
    membership.withStableMembership = async (targets, operation) => {
      assert.strictEqual(targets.length, 2)
      held = true
      try { await operation() } finally { held = false }
    }
    const transition = f.control.transition
    f.control.transition = async action => { assert(held); return transition(action) }
    for (const node of f.nodes) {
      node.runtime.confirmReleasing = async (generation, epoch) => {
        assert(held)
        return { generation, epoch, podUID: node.podUID, processBootID: node.processBootID, phase: 'release-ready' }
      }
    }
    assert.strictEqual((await controller.completeRelease('g1', 1)).phase, 'open')
    assert.strictEqual(f.getRecord().phase, 'open')
  })

  it('reconciles an independently opened epoch and detects partial resume', async () => {
    for (const partial of [false, true]) {
      const f = fixture()
      const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
      await controller.drain('g1')
      await f.control.transition({ type: 'release', generation: 'g1', epoch: 1 })
      await f.control.transition({ type: 'complete', generation: 'g1', epoch: 1 })
      for (const node of f.nodes) {
        node.runtime.resume = async (generation, epoch) => {
          if (partial && node.podUID === 'pod-b') throw new Error('unavailable')
          return { generation, epoch, podUID: node.podUID, processBootID: node.processBootID, phase: 'resumed' }
        }
      }
      if (partial) {
        await assert.rejects(controller.resumeOpened('g1', 1, f.nodes), err => err.resumeAcks[0].phase === 'resumed' && err.resumeAcks[1] === null)
        assert(f.isBlocked())
      } else {
        assert.strictEqual((await controller.resumeOpened('g1', 1, f.nodes)).phase, 'resumed')
      }
      assert.strictEqual(f.getRecord().phase, 'open')
      assert.deepStrictEqual(f.events, ['begin', 'freeze', 'release', 'complete'])
    }
  })

  it('commits durable begin before participant drains and freeze after all ACKs', async () => {
    const f = fixture()
    for (const node of f.nodes) {
      const original = node.runtime.drain
      node.runtime.drain = async (...args) => {
        assert.deepStrictEqual(f.events, ['begin'])
        return original(...args)
      }
    }
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    const result = await controller.drain('g1')
    assert.strictEqual(result.epoch, 1)
    assert.deepStrictEqual(f.events, ['begin', 'freeze'])
    assert.strictEqual(f.getRecord().phase, 'frozen')
  })

  it('leaves persistent fence draining and blocks controller if a participant fails', async () => {
    const f = fixture(true)
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    await assert.rejects(controller.drain('g1'), /manual reconciliation/)
    assert.strictEqual(f.getRecord().phase, 'draining')
    assert.strictEqual(f.isBlocked(), true)
    assert.deepStrictEqual(f.events, ['begin'])
  })

  it('rejects stale participant boot identity without freezing', async () => {
    const f = fixture()
    const original = f.nodes[1].runtime.drain
    f.nodes[1].runtime.drain = async (...args) => ({ ...await original(...args), processBootID: 'stale' })
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    await assert.rejects(controller.drain('g1'), /manual reconciliation/)
    assert.strictEqual(f.getRecord().phase, 'draining')
    assert.strictEqual(f.isBlocked(), true)
  })

  it('rejects participant ACKs with incorrect epoch or generation', async () => {
    for (const wrong of [{ epoch: 0 }, { generation: 'previous' }]) {
      const f = fixture()
      const original = f.nodes[0].runtime.drain
      f.nodes[0].runtime.drain = async (...args) => ({ ...await original(...args), ...wrong })
      const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
      await assert.rejects(controller.drain('g1'), /manual reconciliation/)
      assert.strictEqual(f.getRecord().phase, 'draining')
    }
  })

  it('times out a stalled participant and never freezes after a late ACK', async () => {
    const f = fixture()
    let finish
    const original = f.nodes[1].runtime.drain
    f.nodes[1].runtime.drain = async (...args) => new Promise(resolve => { finish = () => resolve(original(...args)) })
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes }, 10)
    await assert.rejects(controller.drain('g1'), /manual reconciliation/)
    assert.strictEqual(f.getRecord().phase, 'draining')
    assert.strictEqual(f.isBlocked(), true)
    finish()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepStrictEqual(f.events, ['begin'])
  })

  it('rejects invalid participant timeout configuration', () => {
    const f = fixture()
    assert.throws(() => new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes }, 0), /positive participant timeout/)
  })

  it('collects all prepared ACKs without changing durable frozen state', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'freeze', epoch: 1, generation: 'g1' })
    for (const node of f.nodes) {
      node.runtime.prepareResume = async (generation, epoch) => ({
        podUID: node.podUID, processBootID: node.processBootID, generation, epoch, phase: 'prepared'
      })
    }
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    const result = await controller.prepareResume('g1', 1)
    assert.strictEqual(result.acks.length, 2)
    assert.strictEqual(result.preparedOnly, true)
    assert.strictEqual(f.getRecord().phase, 'frozen')
    assert.deepStrictEqual(f.events, ['begin', 'freeze'])
  })

  it('rejects stale prepared boot identity and remains frozen', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'freeze', epoch: 1, generation: 'g1' })
    for (const node of f.nodes) {
      node.runtime.prepareResume = async (generation, epoch) => ({
        podUID: node.podUID, processBootID: node.processBootID, generation, epoch, phase: 'prepared'
      })
    }
    f.nodes[1].runtime.prepareResume = async () => ({
      podUID: 'pod-b', processBootID: 'stale', generation: 'g1', epoch: 1, phase: 'prepared'
    })
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    await assert.rejects(controller.prepareResume('g1', 1), /manual reconciliation/)
    assert.strictEqual(f.getRecord().phase, 'frozen')
    assert.strictEqual(f.isBlocked(), true)
  })

  it('begins durable release only after all prepared ACKs and never resumes Pods', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'freeze', epoch: 1, generation: 'g1' })
    for (const node of f.nodes) {
      node.runtime.prepareResume = async (generation, epoch) => ({
        podUID: node.podUID, processBootID: node.processBootID, generation, epoch, phase: 'prepared'
      })
      node.runtime.resume = () => { throw new Error('unexpected resume') }
    }
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    const result = await controller.beginRelease('g1', 1)
    assert.strictEqual(result.phase, 'releasing')
    assert.strictEqual(f.getRecord().phase, 'releasing')
    assert.deepStrictEqual(f.events, ['begin', 'freeze', 'release'])
  })

  it('refuses release when a Pod preparation fails', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'freeze', epoch: 1, generation: 'g1' })
    f.nodes[0].runtime.prepareResume = async () => ({
      podUID: 'pod-a', processBootID: 'boot-a', generation: 'g1', epoch: 1, phase: 'prepared'
    })
    f.nodes[1].runtime.prepareResume = async () => { throw new Error('pod offline') }
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    await assert.rejects(controller.beginRelease('g1', 1), /manual reconciliation/)
    assert.strictEqual(f.getRecord().phase, 'frozen')
    assert.strictEqual(f.isBlocked(), true)
  })

  it('confirms all Pods remain frozen during releasing without completing', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'freeze', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'release', epoch: 1, generation: 'g1' })
    for (const node of f.nodes) {
      node.runtime.confirmReleasing = async (generation, epoch) => ({
        podUID: node.podUID, processBootID: node.processBootID, generation, epoch, phase: 'release-ready'
      })
      node.runtime.resume = () => { throw new Error('unexpected resume') }
    }
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    const result = await controller.confirmReleasing('g1', 1)
    assert.strictEqual(result.confirmedOnly, true)
    assert.strictEqual(f.getRecord().phase, 'releasing')
    assert.deepStrictEqual(f.events, ['begin', 'freeze', 'release'])
  })

  it('fails closed on a missing release-ready ACK', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'freeze', epoch: 1, generation: 'g1' })
    await f.control.transition({ type: 'release', epoch: 1, generation: 'g1' })
    f.nodes[0].runtime.confirmReleasing = async () => ({
      podUID: 'pod-a', processBootID: 'boot-a', generation: 'g1', epoch: 1, phase: 'release-ready'
    })
    f.nodes[1].runtime.confirmReleasing = async () => { throw new Error('pod unavailable') }
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    await assert.rejects(controller.confirmReleasing('g1', 1), /manual reconciliation/)
    assert.strictEqual(f.getRecord().phase, 'releasing')
    assert.strictEqual(f.isBlocked(), true)
  })

  it('rejects non-open persistent state before contacting participants', async () => {
    const f = fixture()
    await f.control.transition({ type: 'begin', epoch: 1, generation: 'previous' })
    const controller = new WriteFenceDurableController(f.control, f.nodes, { list: async () => f.nodes })
    await assert.rejects(controller.drain('g2'), /not open/)
    assert.strictEqual(f.getRecord().phase, 'draining')
  })
})
