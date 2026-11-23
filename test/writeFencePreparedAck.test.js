/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { validatePreparedAcks } = require('../lib/writeFencePreparedAck')

const targets = [{ podUID: 'a', processBootID: 'boot-a' }, { podUID: 'b', processBootID: 'boot-b' }]
const ack = target => ({ ...target, phase: 'prepared', epoch: 7, generation: 'g1' })

describe('prepared ACK completeness', () => {
  it('accepts a complete exact set', () => {
    assert.strictEqual(validatePreparedAcks(targets, targets.map(ack).reverse(), 'g1', 7), true)
  })

  it('rejects missing, duplicated, stale and forged ACKs', () => {
    const good = targets.map(ack)
    for (const bad of [good.slice(0, 1), [good[0], good[0]],
      [good[0], { ...good[1], processBootID: 'old' }],
      [good[0], { ...good[1], epoch: 8 }],
      [good[0], { ...good[1], generation: 'old' }],
      [good[0], { ...good[1], phase: 'frozen' }]]) {
      assert.strictEqual(validatePreparedAcks(targets, bad, 'g1', 7), false)
    }
  })
})
