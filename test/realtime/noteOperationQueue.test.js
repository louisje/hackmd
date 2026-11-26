/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { WriteDrainGate } = require('../../lib/writeDrainGate')
const { NoteOperationQueue } = require('../../lib/realtime/noteOperationQueue')

describe('Note operation queue', () => {
  it('serializes admitted work and includes queued work in drain accounting', async () => {
    const gate = new WriteDrainGate()
    const queue = new NoteOperationQueue(gate)
    const order = []
    let release
    const barrier = new Promise(resolve => { release = resolve })
    const a = queue.submit(async () => { order.push('a-start'); await barrier; order.push('a-end') })
    const b = queue.submit(async () => { order.push('b') })
    gate.begin('drain-test')
    await assert.rejects(queue.submit(() => {}), /drain active/)
    await Promise.resolve()
    assert.deepEqual(order, ['a-start'])
    assert.equal(gate.active, 2)
    release()
    await Promise.all([a, b, gate.waitForIdle(), queue.waitForIdle()])
    assert.deepEqual(order, ['a-start', 'a-end', 'b'])
    assert.equal(gate.active, 0)
  })
  it('fails closed after ambiguous persistence and never runs queued successors', async () => {
    const queue = new NoteOperationQueue(new WriteDrainGate())
    let ran = false
    const a = queue.submit(async () => { throw new Error('ambiguous commit') })
    const b = queue.submit(() => { ran = true })
    await Promise.all([assert.rejects(a, /ambiguous/), assert.rejects(b, /ambiguous/)])
    await assert.rejects(queue.submit(() => { ran = true }), /ambiguous/)
    await queue.waitForIdle()
    assert.equal(ran, false)
    assert.equal(queue.pending, 0)
  })
})
