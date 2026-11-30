/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { normalizeMembership, sameMembership } = require('../lib/writeFenceMembership')
const { WriteFenceDurableController } = require('../lib/writeFenceDurableController')
const { transitionFenceState } = require('../lib/writeFenceState')

const members = [
  { podUID: 'pod-a', processBootID: 'boot-a' },
  { podUID: 'pod-b', processBootID: 'boot-b' }
]

describe('write fence authoritative membership checks', () => {
  it('compares identities independent of ordering and rejects duplicates/restarts', () => {
    assert.strictEqual(sameMembership(members, [...members].reverse()), true)
    assert.strictEqual(sameMembership(members, [{ ...members[0], processBootID: 'new' }, members[1]]), false)
    assert.strictEqual(sameMembership(members, [members[0], members[0]]), false)
    assert.strictEqual(sameMembership(members, [members[0]]), false)
    assert.throws(() => normalizeMembership([]), /empty/)
  })

  it('blocks before begin if independent membership has an unexpected writer', async () => {
    let record = { phase: 'open', epoch: 0, generation: null }
    let blocked = false
    const control = {
      status: () => ({ phase: blocked ? 'lost' : 'active' }),
      start: async () => record,
      store: { read: async () => ({ record }) },
      transition: async action => { record = transitionFenceState(record, action) },
      failClosed: () => { blocked = true }
    }
    const nodes = members.map(member => ({ ...member, runtime: { drain: async () => { throw new Error('should not run') } } }))
    const membership = { list: async () => [...members, { podUID: 'pod-c', processBootID: 'boot-c' }] }
    await assert.rejects(new WriteFenceDurableController(control, nodes, membership).drain('g1'), /membership differs/)
    assert.strictEqual(record.phase, 'open')
    assert.strictEqual(blocked, true)
  })

  it('preserves draining fence if membership changes after Pod ACKs', async () => {
    let record = { phase: 'open', epoch: 0, generation: null }
    let blocked = false
    let acknowledgements = 0
    const control = {
      status: () => ({ phase: blocked ? 'lost' : 'active' }),
      start: async () => record,
      store: { read: async () => ({ record }) },
      transition: async action => { record = transitionFenceState(record, action) },
      failClosed: () => { blocked = true }
    }
    const nodes = members.map(member => ({
      ...member,
      runtime: { drain: async (generation, epoch) => {
        acknowledgements++
        return {
          ...member,
          generation,
          epoch,
          phase: 'frozen',
          activeWrites: 0,
          persistenceErrors: 0,
          unresolvedErrors: [],
          dirty: { activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 },
          revision: { activeRevisionWrites: 0, persistenceErrors: 0 }
        }
      } }
    }))
    const membership = { list: async () => acknowledgements === members.length
      ? [{ ...members[0], processBootID: 'restarted' }, members[1]]
      : members }
    await assert.rejects(new WriteFenceDurableController(control, nodes, membership).drain('g1'), /manual reconciliation/)
    assert.strictEqual(acknowledgements, members.length)
    assert.strictEqual(record.phase, 'draining')
    assert.strictEqual(blocked, true)
  })
})
