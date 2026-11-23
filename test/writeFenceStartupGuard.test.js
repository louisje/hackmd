/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceStartupGuard } = require('../lib/writeFenceStartupGuard')

const open = epoch => ({ record: { phase: 'open', epoch, generation: null }, revision: 1 })

describe('write fence startup guard prototype', () => {
  it('blocks by default until a persisted open epoch is verified', async () => {
    const guard = new WriteFenceStartupGuard({ read: async () => open(5) })
    assert.strictEqual(guard.canStartWriters(), false)
    await guard.verify()
    assert.deepStrictEqual(guard.status(), { phase: 'verified', epoch: 5 })
    assert.strictEqual(guard.canStartWriters(), true)
    guard.block()
    assert.strictEqual(guard.canStartWriters(), false)
  })

  it('fails closed on unavailable storage or draining fence', async () => {
    const guard = new WriteFenceStartupGuard({ read: async () => { throw new Error('offline') } })
    await assert.rejects(guard.verify(), /offline/)
    assert.strictEqual(guard.canStartWriters(), false)
    const frozen = new WriteFenceStartupGuard({ read: async () => ({ record: { phase: 'frozen', epoch: 8, generation: 'g8' } }) })
    await assert.rejects(frozen.verify(), /not open/)
    assert.strictEqual(frozen.canStartWriters(), false)
  })

  it('ignores stale verification completing after a later blocked result', async () => {
    let release
    let calls = 0
    const guard = new WriteFenceStartupGuard({
      read: () => ++calls === 1 ? new Promise(resolve => { release = resolve }) : Promise.reject(new Error('storage down'))
    })
    const first = guard.verify()
    await assert.rejects(guard.verify(), /storage down/)
    release(open(4))
    await assert.rejects(first, /superseded/)
    assert.strictEqual(guard.canStartWriters(), false)
  })

  it('does not allow an in-flight verification to override explicit block', async () => {
    let release
    const guard = new WriteFenceStartupGuard({ read: () => new Promise(resolve => { release = resolve }) })
    const pending = guard.verify()
    guard.block()
    release(open(9))
    await assert.rejects(pending, /superseded/)
    assert.strictEqual(guard.canStartWriters(), false)
  })
})
