/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const viewcount = require('../lib/writeFenceViewcount')

describe('opt-in GET viewcount writer fencing', () => {
  afterEach(() => viewcount.setWriterFence(null))

  it('preserves existing increment behavior without opt-in', async () => {
    const note = { increment: async (field, options) => {
      assert.strictEqual(field, 'viewcount')
      assert.strictEqual(options, undefined)
      return 'counted'
    } }
    assert.strictEqual(await viewcount.incrementViewcount(note), 'counted')
  })

  it('uses the verified writer transaction when installed', async () => {
    const tx = { id: 1 }
    let calls = 0
    viewcount.setWriterFence({ run: async callback => {
      calls++
      return callback(tx)
    } })
    const note = { increment: async (field, options) => {
      assert.strictEqual(field, 'viewcount')
      assert.deepStrictEqual(options, { transaction: tx })
      return 'counted'
    } }
    assert.strictEqual(await viewcount.incrementViewcount(note), 'counted')
    assert.strictEqual(calls, 1)
  })

  it('does not mutate when runtime rejects closed fence', async () => {
    viewcount.setWriterFence({ run: async () => { throw new Error('fence closed') } })
    let mutated = false
    await assert.rejects(viewcount.incrementViewcount({ increment: async () => { mutated = true } }), /fence closed/)
    assert.strictEqual(mutated, false)
  })

  it('rejects invalid runtime and note', async () => {
    assert.throws(() => viewcount.setWriterFence({}), /runtime/)
    await assert.rejects(viewcount.incrementViewcount({}), /note.increment/)
  })
})
