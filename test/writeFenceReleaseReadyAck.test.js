/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { validateReleaseReadyAcks } = require('../lib/writeFenceReleaseReadyAck')

const targets = [{ podUID: 'a', processBootID: 'boot-a' }, { podUID: 'b', processBootID: 'boot-b' }]
const ack = target => ({ ...target, phase: 'release-ready', epoch: 7, generation: 'g1' })

describe('release-ready ACK completeness', () => {
  it('accepts a complete set of exact release-ready identities', () => {
    assert.strictEqual(validateReleaseReadyAcks(targets, targets.map(ack).reverse(), 'g1', 7), true)
  })

  it('rejects missing, duplicate, stale and mismatched ACKs', () => {
    const good = targets.map(ack)
    for (const bad of [good.slice(0, 1), [good[0], good[0]],
      [good[0], { ...good[1], processBootID: 'stale' }],
      [good[0], { ...good[1], epoch: 8 }],
      [good[0], { ...good[1], generation: 'other' }],
      [good[0], { ...good[1], phase: 'prepared' }]]) {
      assert.strictEqual(validateReleaseReadyAcks(targets, bad, 'g1', 7), false)
    }
  })
})
