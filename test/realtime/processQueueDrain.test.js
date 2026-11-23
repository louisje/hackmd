/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { ProcessQueue } = require('../../lib/realtime/processQueue')

describe('ProcessQueue in-flight deduplication', () => {
  it('retains the task key until asynchronous processing completes', async () => {
    const queue = new ProcessQueue({})
    let release
    let started
    const startedPromise = new Promise(resolve => { started = resolve })
    assert.strictEqual(queue.push('socket1', () => {
      started()
      return new Promise(resolve => { release = resolve })
    }), true)
    try {
      await startedPromise
      assert.strictEqual(queue.checkTaskIsInQueue('socket1'), true)
      assert.strictEqual(queue.push('socket1', async () => {}), false)
      release()
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(queue.checkTaskIsInQueue('socket1'), false)
    } finally {
      queue.stop()
    }
  })

  it('rejects a full queue without replacing existing work', () => {
    const queue = new ProcessQueue({ maximumLength: 1, proactiveMode: false })
    assert.strictEqual(queue.push('socket1', async () => {}), true)
    assert.strictEqual(queue.push('socket2', async () => {}), false)
    assert.strictEqual(queue.checkTaskIsInQueue('socket1'), true)
    assert.strictEqual(queue.checkTaskIsInQueue('socket2'), false)
    queue.stop()
  })
})
