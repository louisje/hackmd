/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { transitionFenceState, mayAdmitWrites } = require('../lib/writeFenceState')

const initial = () => ({ phase: 'open', epoch: 3, generation: null })
const apply = (state, type, epoch = 4, generation = 'g4') => transitionFenceState(state, { type, epoch, generation })

describe('durable write fence state transition model', () => {
  it('models a monotonic full lifecycle without resetting epoch', () => {
    const draining = apply(initial(), 'begin')
    assert.strictEqual(draining.phase, 'draining')
    assert.strictEqual(mayAdmitWrites(draining, 4), false)
    const frozen = apply(draining, 'freeze')
    const releasing = apply(frozen, 'release')
    const open = apply(releasing, 'complete')
    assert.deepStrictEqual(open, { phase: 'open', epoch: 4, generation: null })
    assert.strictEqual(mayAdmitWrites(open, 3), false)
    assert.strictEqual(mayAdmitWrites(open, 4), true)
  })

  it('rejects old epochs and replayed generations', () => {
    assert.throws(() => apply(initial(), 'begin', 3), /invalid begin/)
    const draining = apply(initial(), 'begin')
    assert.throws(() => apply(draining, 'freeze', 3), /invalid freeze/)
    assert.throws(() => apply(draining, 'release'), /invalid release/)
    assert.throws(() => apply(draining, 'begin', 5, 'g5'), /invalid begin/)
  })

  it('keeps failures closed and requires explicit recovery design', () => {
    const draining = apply(initial(), 'begin')
    const failed = apply(draining, 'fail')
    assert.strictEqual(failed.phase, 'failed')
    assert.strictEqual(mayAdmitWrites(failed, 4), false)
    assert.throws(() => apply(failed, 'complete'), /invalid complete/)
    assert.throws(() => apply(failed, 'begin', 5, 'g5'), /invalid begin/)
  })

  it('does not admit writes on missing or invalid persisted state', () => {
    assert.strictEqual(mayAdmitWrites(null, 0), false)
    assert.strictEqual(mayAdmitWrites({ phase: 'open', epoch: 1, generation: null }, 0), false)
    assert.strictEqual(mayAdmitWrites({ phase: 'open', epoch: -1, generation: null }, -1), false)
  })
})
