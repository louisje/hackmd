/* eslint-env mocha */
'use strict'
const assert = require('assert')
const { WriteFenceParticipant } = require('../lib/writeFenceParticipant')

describe('Participant resume handshake', () => {
  function setup () {
    let record = { phase: 'releasing', epoch: 2, generation: 'g' }
    let calls = 0
    const gate = { phase: 'frozen', generation: 'g', activeWrites: 0, persistenceErrors: 0, unresolvedErrors: [] }
    const runtime = { drain () {}, beginDrain () {}, status () {}, prepareResume: () => gate }
    const participant = new WriteFenceParticipant(runtime, { podUID: 'p', processBootID: 'b' }, { read: async () => ({ record }) }, async () => { calls++; return { phase: 'resumed' } })
    participant.started = true
    return { participant, open: () => { record = { phase: 'open', epoch: 2, generation: null } }, calls: () => calls }
  }
  it('requires release readiness and returns the same ACK for retries', async () => {
    const { participant, open, calls } = setup()
    await assert.rejects(participant.resume('g', 2), /readiness/)
    await participant.confirmReleasing('g', 2)
    open()
    await assert.rejects(participant.resume('wrong', 2), /readiness/)
    const ack = await participant.resume('g', 2)
    assert.deepStrictEqual(ack, { generation: 'g', epoch: 2, podUID: 'p', processBootID: 'b', phase: 'resumed' })
    assert.deepStrictEqual(await participant.resume('g', 2), ack)
    assert.strictEqual(calls(), 1)
  })
  it('does not resume while releasing and caches failure', async () => {
    const { participant, open, calls } = setup()
    await participant.confirmReleasing('g', 2)
    await assert.rejects(participant.resume('g', 2), /not open/)
    open()
    await assert.rejects(participant.resume('g', 2), /not open/)
    assert.strictEqual(calls(), 0)
  })
})
