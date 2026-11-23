/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { validateFrozenAcks } = require('../lib/writeFenceAck')

const targets = [{ podUID: 'pod-a', processBootID: 'boot-a' }, { podUID: 'pod-b', processBootID: 'boot-b' }]
const ack = (podUID, processBootID) => ({
  podUID,
  processBootID,
  generation: 'g1',
  epoch: 7,
  phase: 'frozen',
  activeWrites: 0,
  persistenceErrors: 0,
  unresolvedErrors: [],
  dirty: { activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 },
  revision: { activeRevisionWrites: 0, persistenceErrors: 0 }
})

describe('distributed write fence ACK validation', () => {
  it('accepts an exact frozen set', () => {
    assert.strictEqual(validateFrozenAcks(targets, [ack('pod-a', 'boot-a'), ack('pod-b', 'boot-b')], 'g1', 7), true)
  })

  it('rejects missing, duplicate and unexpected Pods', () => {
    const a = ack('pod-a', 'boot-a')
    assert.strictEqual(validateFrozenAcks(targets, [a], 'g1', 7), false)
    assert.strictEqual(validateFrozenAcks(targets, [a, a], 'g1', 7), false)
    assert.strictEqual(validateFrozenAcks(targets, [a, ack('pod-c', 'boot-c')], 'g1', 7), false)
  })

  it('rejects stale generations, epochs and changed process identity', () => {
    const a = ack('pod-a', 'boot-a')
    const b = ack('pod-b', 'boot-b')
    assert.strictEqual(validateFrozenAcks(targets, [a, { ...b, generation: 'old' }], 'g1', 7), false)
    assert.strictEqual(validateFrozenAcks(targets, [a, { ...b, epoch: 6 }], 'g1', 7), false)
    assert.strictEqual(validateFrozenAcks(targets, [a, { ...b, processBootID: 'restarted' }], 'g1', 7), false)
  })

  it('rejects non-frozen and unresolved writes', () => {
    const a = ack('pod-a', 'boot-a')
    const b = ack('pod-b', 'boot-b')
    for (const change of [
      { phase: 'draining' }, { activeWrites: 1 }, { persistenceErrors: 1 },
      { unresolvedErrors: ['disconnect:n1'] }, { dirty: { activeDirtyNoteWrites: 0, pendingDirtyNotes: 1 } },
      { revision: { activeRevisionWrites: 0, persistenceErrors: 1 } }, { dirty: undefined }
    ]) {
      assert.strictEqual(validateFrozenAcks(targets, [a, { ...b, ...change }], 'g1', 7), false)
    }
  })
})
