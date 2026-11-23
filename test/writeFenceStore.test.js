/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceStore } = require('../lib/writeFenceStore')

function adapter () {
  let revision = 1
  let record = { phase: 'open', epoch: 1, generation: null }
  return {
    read: async () => ({ revision, record: { ...record } }),
    compareAndSwap: async (expected, next) => {
      if (revision !== expected) return false
      record = { ...next }
      revision++
      return true
    }
  }
}

describe('write fence CAS adapter contract', () => {
  it('moves through persisted transition states', async () => {
    const store = new WriteFenceStore(adapter())
    assert.strictEqual(await store.canAdmit(1), true)
    await store.transition({ type: 'begin', epoch: 2, generation: 'g2' })
    assert.strictEqual(await store.canAdmit(1), false)
    assert.strictEqual(await store.canAdmit(2), false)
    await store.transition({ type: 'freeze', epoch: 2, generation: 'g2' })
    await store.transition({ type: 'release', epoch: 2, generation: 'g2' })
    await store.transition({ type: 'complete', epoch: 2, generation: 'g2' })
    assert.strictEqual(await store.canAdmit(1), false)
    assert.strictEqual(await store.canAdmit(2), true)
  })

  it('rejects stale CAS revisions', async () => {
    const a = adapter()
    const store = new WriteFenceStore({
      read: a.read,
      compareAndSwap: async (revision, next) => {
        await a.compareAndSwap(revision, { phase: 'open', epoch: 2, generation: null })
        return a.compareAndSwap(revision, next)
      }
    })
    await assert.rejects(store.transition({ type: 'begin', epoch: 2, generation: 'g2' }), /CAS conflict/)
  })

  it('fails closed when storage is missing or unavailable', async () => {
    const store = new WriteFenceStore({
      read: async () => { throw new Error('unavailable') },
      compareAndSwap: async () => true
    })
    assert.strictEqual(await store.canAdmit(1), false)
    await assert.rejects(store.transition({ type: 'begin', epoch: 2, generation: 'g2' }), /unavailable/)
  })
})
