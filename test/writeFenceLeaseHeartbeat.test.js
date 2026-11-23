/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceLeaseHeartbeat } = require('../lib/writeFenceLeaseHeartbeat')

describe('controller lease heartbeat', () => {
  it('renews and stops on failure without reacquiring', async () => {
    let calls = 0
    let blocked = false
    let lost = null
    const session = {
      ttlMs: 30000,
      status: () => ({ phase: 'active' }),
      renew: async () => { if (++calls === 2) throw new Error('offline') },
      block: () => { blocked = true }
    }
    const heartbeat = new WriteFenceLeaseHeartbeat(session, 1000, err => { lost = err })
    heartbeat.start()
    try {
      await heartbeat.tick()
      assert.strictEqual(calls, 1)
      await heartbeat.tick()
      assert.strictEqual(calls, 2)
      assert.strictEqual(blocked, true)
      assert.match(lost.message, /offline/)
      assert.strictEqual(heartbeat.timer, null)
    } finally { heartbeat.stop() }
  })

  it('prevents overlapping renewals', async () => {
    let release
    let calls = 0
    const session = {
      ttlMs: 30000,
      status: () => ({ phase: 'active' }),
      renew: () => { calls++; return new Promise(resolve => { release = resolve }) },
      block: () => {}
    }
    const heartbeat = new WriteFenceLeaseHeartbeat(session, 1000, () => {})
    heartbeat.start()
    try {
      const first = heartbeat.tick()
      await heartbeat.tick()
      assert.strictEqual(calls, 1)
      release()
      await first
    } finally { heartbeat.stop() }
  })
})
