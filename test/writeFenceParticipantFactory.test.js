/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createWriteFenceParticipant } = require('../lib/writeFenceParticipantFactory')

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

  it('rejects invalid injected identities', () => {
    assert.throws(() => createWriteFenceParticipant(runtime, store, {}), /identity required/)
  })
})
