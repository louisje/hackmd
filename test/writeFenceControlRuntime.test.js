/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createWriteFenceControlRuntime } = require('../lib/writeFenceControlRuntime')

function leaseFixture () {
  let token = 0
  return {
    acquire: async () => ++token,
    renew: async () => {},
    release: async () => {}
  }
}

describe('write fence control runtime wiring', () => {
  it('delivers heartbeat renewal failure into fail-closed control session', async () => {
    const lease = leaseFixture()
    const store = { read: async () => ({ record: { phase: 'frozen', epoch: 2, generation: 'g2' } }) }
    const control = createWriteFenceControlRuntime(lease, store, 'controller-a', 30000, 1000)
    await control.start()
    assert.strictEqual(control.status().phase, 'active')
    lease.renew = async () => { throw new Error('offline') }
    try {
      await control.heartbeat.tick()
      assert.strictEqual(control.status().phase, 'lost')
      assert.strictEqual(control.heartbeat.timer, null)
      await assert.rejects(control.transition({ type: 'release' }), /not active/)
    } finally { control.failClosed() }
  })

  it('does not reopen persistent frozen state when a new controller starts', async () => {
    const lease = leaseFixture()
    const actions = []
    const store = {
      read: async () => ({ record: { phase: 'frozen', epoch: 9, generation: 'g9' } }),
      transitionWithLease: async (...args) => { actions.push(args); return { phase: 'releasing' } }
    }
    const control = createWriteFenceControlRuntime(lease, store, 'controller-b', 30000, 1000)
    try {
      const record = await control.start()
      assert.strictEqual(record.phase, 'frozen')
      assert.deepStrictEqual(actions, [])
      await control.transition({ type: 'release', epoch: 9, generation: 'g9' })
      assert.deepStrictEqual(actions[0], [{ type: 'release', epoch: 9, generation: 'g9' }, 'controller-b', 1])
      await control.close()
    } finally { control.heartbeat.stop() }
  })
})
