/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceParticipant } = require('../lib/writeFenceParticipant')
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { createWriteDrainRuntime } = require('../lib/writeDrainRuntime')

function fixture () {
  const gate = new WriteDrainGate()
  const dirty = {
    stop: () => {},
    waitForInFlight: async () => {},
    flushDirtyNotes: async () => {},
    getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 })
  }
  const revision = {
    stop: () => {},
    waitForInFlight: async () => {},
    flushRevisions: async () => {},
    getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
  }
  const runtime = createWriteDrainRuntime({ updateDirtyNoteJob: dirty, saveRevisionJob: revision }, gate, 100)
  const record = { epoch: 7, generation: 'g1', phase: 'draining' }
  const store = { read: async () => ({ record, revision: 1 }) }
  return { gate, runtime, record, store, participant: new WriteFenceParticipant(runtime, { podUID: 'pod-a', processBootID: 'boot-a' }, store) }
}

describe('local write fence participant adapter', () => {
  it('returns complete ACK using actual frozen gate status', async () => {
    const f = fixture()
    const ack = await f.participant.drain('g1', 7)
    assert.deepStrictEqual([ack.generation, ack.epoch, ack.podUID, ack.processBootID, ack.phase],
      ['g1', 7, 'pod-a', 'boot-a', 'frozen'])
    assert.strictEqual(ack.activeWrites, 0)
    await assert.rejects(f.participant.drain('g1', 7), /already drained/)
  })

  it('rejects mismatched frozen generation and never retries', async () => {
    const bad = new WriteFenceParticipant({
      status: () => ({}),
      beginDrain: () => {},
      drain: async () => ({ gate: { generation: 'old', phase: 'frozen', activeWrites: 0, persistenceErrors: 0, unresolvedErrors: [] },
        dirty: { activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 },
        revision: { activeRevisionWrites: 0, persistenceErrors: 0 } })
    }, { podUID: 'pod-a', processBootID: 'boot-a' }, { read: async () => ({ record: { epoch: 7, generation: 'g1', phase: 'draining' } }) })
    await assert.rejects(bad.drain('g1', 7), /did not safely freeze/)
    await assert.rejects(bad.drain('g1', 7), /already drained/)
  })

  it('refuses to drain when durable epoch or generation differs', async () => {
    for (const change of [{ epoch: 8 }, { generation: 'other' }, { phase: 'open' }]) {
      const f = fixture()
      Object.assign(f.record, change)
      await assert.rejects(f.participant.drain('g1', 7), /persistent fence mismatch/)
      assert.strictEqual(f.gate.status().phase, 'draining')
      await assert.rejects(f.participant.drain('g1', 7), /persistent fence mismatch/)
    }
  })

  it('rejects ACK if durable fence changes while local drain is in progress', async () => {
    const f = fixture()
    const original = f.runtime.drain
    f.runtime.drain = async generation => {
      const result = await original(generation)
      f.record.epoch = 8
      return result
    }
    await assert.rejects(f.participant.drain('g1', 7), /persistent fence mismatch/)
    assert.strictEqual(f.gate.status().phase, 'frozen')
  })

  it('fails closed if the durable store becomes unavailable and retries only the same drain after recovery', async () => {
    const f = fixture()
    const read = f.store.read
    f.store.read = async () => { throw new Error('database unavailable') }
    await assert.rejects(f.participant.drain('g1', 7), /database unavailable/)
    assert.strictEqual(f.gate.status().phase, 'draining')
    f.store.read = read
    const ack = await f.participant.drain('g1', 7)
    assert.strictEqual(ack.phase, 'frozen')
    await assert.rejects(f.participant.drain('g2', 8), /already drained/)
  })

  it('prepares only after local drain and durable freeze without resuming', async () => {
    const f = fixture()
    await assert.rejects(f.participant.prepareResume('g1', 7), /not completed/)
    await f.participant.drain('g1', 7)
    await assert.rejects(f.participant.prepareResume('g1', 7), /not frozen/)
    f.record.phase = 'frozen'
    const ack = await f.participant.prepareResume('g1', 7)
    assert.deepStrictEqual([ack.phase, ack.epoch, ack.generation], ['prepared', 7, 'g1'])
    assert.strictEqual(f.gate.status().phase, 'frozen')
  })

  it('rejects changed epoch and failed local prepare without opening writes', async () => {
    const f = fixture()
    await f.participant.drain('g1', 7)
    f.record.phase = 'frozen'
    f.record.epoch = 8
    await assert.rejects(f.participant.prepareResume('g1', 7), /not frozen/)
    f.record.epoch = 7
    f.runtime.prepareResume = () => ({ phase: 'resumed', generation: 'g1', activeWrites: 0, persistenceErrors: 0, unresolvedErrors: [] })
    await assert.rejects(f.participant.prepareResume('g1', 7), /not safely prepared/)
    assert.strictEqual(f.gate.status().phase, 'frozen')
  })

  it('rejects durable fence changes during prepare', async () => {
    const f = fixture()
    await f.participant.drain('g1', 7)
    f.record.phase = 'frozen'
    f.runtime.prepareResume = generation => {
      f.record.phase = 'releasing'
      return f.gate.status()
    }
    await assert.rejects(f.participant.prepareResume('g1', 7), /changed during prepare/)
    assert.strictEqual(f.gate.status().phase, 'frozen')
  })

  it('confirms releasing while keeping the local gate frozen', async () => {
    const f = fixture()
    await f.participant.drain('g1', 7)
    f.record.phase = 'releasing'
    const ack = await f.participant.confirmReleasing('g1', 7)
    assert.deepStrictEqual([ack.phase, ack.epoch, ack.processBootID], ['release-ready', 7, 'boot-a'])
    assert.strictEqual(f.gate.status().phase, 'frozen')
  })

  it('rejects wrong releasing epoch and phase without resuming', async () => {
    const f = fixture()
    await f.participant.drain('g1', 7)
    f.record.phase = 'frozen'
    await assert.rejects(f.participant.confirmReleasing('g1', 7), /not releasing/)
    f.record.phase = 'releasing'
    await assert.rejects(f.participant.confirmReleasing('g1', 8), /not releasing/)
    assert.strictEqual(f.gate.status().phase, 'frozen')
  })

  it('keeps the local gate draining if flush fails', async () => {
    const f = fixture()
    f.runtime.drain = async generation => {
      assert.strictEqual(f.gate.status().generation, generation)
      throw new Error('flush failed')
    }
    await assert.rejects(f.participant.drain('g1', 7), /flush failed/)
    assert.strictEqual(f.gate.status().phase, 'draining')
  })
})
