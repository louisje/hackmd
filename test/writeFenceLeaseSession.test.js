/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceLeaseSession } = require('../lib/writeFenceLeaseSession')

function fakeLease () {
  let next = 0
  return {
    acquire: async () => ++next,
    renew: async () => {},
    release: async () => {}
  }
}

describe('write fence controller lease session', () => {
  it('acquires, renews, transitions only through guarded CAS and releases', async () => {
    const session = new WriteFenceLeaseSession(fakeLease(), 'controller', 30000)
    const calls = []
    const store = { transitionWithLease: async (...args) => { calls.push(args); return { phase: 'draining' } } }
    await assert.rejects(session.transition(store, { type: 'begin' }), /not active/)
    assert.strictEqual(await session.acquire(), 1)
    await session.renew()
    assert.deepStrictEqual(await session.transition(store, { type: 'begin' }), { phase: 'draining' })
    assert.deepStrictEqual(calls[0], [{ type: 'begin' }, 'controller', 1])
    await session.release()
    assert.strictEqual(session.status().phase, 'released')
    await assert.rejects(session.transition(store, {}), /not active/)
  })

  it('blocks transitions while a renewal is pending and after renewal fails', async () => {
    let rejectRenew
    const lease = fakeLease()
    lease.renew = () => new Promise((resolve, reject) => { rejectRenew = reject })
    const session = new WriteFenceLeaseSession(lease, 'controller', 30000)
    await session.acquire()
    const pending = session.renew()
    await assert.rejects(session.transition({ transitionWithLease: async () => {} }, {}), /not active/)
    rejectRenew(new Error('network timeout'))
    await assert.rejects(pending, /network timeout/)
    assert.strictEqual(session.status().phase, 'lost')
    await assert.rejects(session.renew(), /not active/)
  })

  it('fails closed on guarded CAS failure and refuses unguarded store', async () => {
    const session = new WriteFenceLeaseSession(fakeLease(), 'controller', 30000)
    await session.acquire()
    await assert.rejects(session.transition({}, {}), /guarded store required/)
    await assert.rejects(session.transition({ transitionWithLease: async () => { throw new Error('lease lost') } }, {}), /lease lost/)
    assert.strictEqual(session.status().phase, 'lost')
  })

  it('serializes transitions against renew and release', async () => {
    const session = new WriteFenceLeaseSession(fakeLease(), 'controller', 30000)
    await session.acquire()
    let finish
    const pending = session.transition({ transitionWithLease: () => new Promise(resolve => { finish = resolve }) }, { type: 'begin' })
    await session.renew()
    await assert.rejects(session.release(), /not active/)
    await assert.rejects(session.transition({ transitionWithLease: async () => {} }, {}), /not active/)
    finish({ phase: 'draining' })
    await pending
    await session.renew()
    await session.release()
  })

  it('ignores a late renewal after an explicit block', async () => {
    let resolveRenew
    const lease = fakeLease()
    lease.renew = () => new Promise(resolve => { resolveRenew = resolve })
    const session = new WriteFenceLeaseSession(lease, 'controller', 30000)
    await session.acquire()
    const pending = session.renew()
    session.block()
    resolveRenew()
    await assert.rejects(pending, /interrupted/)
    assert.strictEqual(session.status().phase, 'lost')
  })
})
