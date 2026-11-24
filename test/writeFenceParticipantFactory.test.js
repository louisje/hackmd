/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createWriteFenceParticipant, createProductionParticipant } = require('../lib/writeFenceParticipantFactory')

const identity = Object.freeze({ podUID: '11111111-2222-4333-8444-555555555555', processBootID: 'boot-1' })
const store = { read: async () => ({ record: { epoch: 1, phase: 'draining', generation: 'g1' } }) }
const runtime = {
  status: () => ({}),
  beginDrain: () => {},
  drain: async generation => ({
    gate: { generation, phase: 'frozen', activeWrites: 0, persistenceErrors: 0, unresolvedErrors: [] },
    dirty: { activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 },
    revision: { activeRevisionWrites: 0, persistenceErrors: 0 }
  })
}

describe('opt-in write fence participant factory', () => {
  it('uses supplied process identity without trusting a request identity', async () => {
    const participant = createWriteFenceParticipant(runtime, store, identity)
    const ack = await participant.drain('g1', 1)
    assert.strictEqual(ack.podUID, identity.podUID)
    assert.strictEqual(ack.processBootID, identity.processBootID)
  })

  it('reverifies exact epoch before local resume and blocks on shutdown race', async () => {
    const events = []
    let stopping = false
    const local = { ...runtime, prepareResume: () => events.push('prepare'), resume: () => { events.push('resume'); return { phase: 'resumed' } } }
    const writer = { verify: async epoch => { events.push(epoch); return { phase: 'verified', epoch } }, block: () => events.push('block') }
    const participant = createProductionParticipant(local, store, identity, writer, () => stopping)
    assert.deepStrictEqual(await participant.resumeLocal('g1', 2), { phase: 'resumed' })
    assert.deepStrictEqual(events, ['prepare', 2, 'resume'])
    writer.verify = async epoch => { stopping = true; return { phase: 'verified', epoch } }
    await assert.rejects(participant.resumeLocal('g1', 2), /interrupted/)
    assert.deepStrictEqual(events.slice(3), ['prepare', 'block'])
  })

  it('blocks writer on unexpected epoch without reopening local gate', async () => {
    let blocked = false
    const local = { ...runtime, prepareResume () {}, resume: () => assert.fail('must not resume') }
    const writer = { verify: async () => ({ phase: 'verified', epoch: 3 }), block: () => { blocked = true } }
    const participant = createProductionParticipant(local, store, identity, writer, () => false)
    await assert.rejects(participant.resumeLocal('g1', 2), /interrupted/)
    assert(blocked)
  })

  it('creates a scope only after durable verification and revokes it after drain', async () => {
    const events = []
    let escaped
    const local = { ...runtime,
      status: () => ({ gate: { phase: 'draining', generation: 'g1' } }),
      resume () {},
      drain: async (generation, scope) => {
        escaped = scope.run
        await scope.run(async tx => events.push(tx))
        await scope.finish()
        return runtime.drain(generation)
      } }
    const writer = { verify () {},
      block: () => events.push('block'),
      writer: {
        sequelize: { transaction: fn => fn('tx') },
        verifyDrainTransaction: async (epoch, generation) => events.push([epoch, generation])
      } }
    const participant = createProductionParticipant(local, store, identity, writer, () => false)
    await participant.drain('g1', 1)
    assert.deepStrictEqual(events, [[1, 'g1'], 'tx', 'block'])
    await assert.rejects(escaped(() => assert.fail()), /inactive/)
  })

  it('rejects invalid injected identities', () => {
    assert.throws(() => createWriteFenceParticipant(runtime, store, {}), /identity required/)
  })
})
