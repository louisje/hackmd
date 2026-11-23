/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createWriteFenceControlRuntime } = require('../lib/writeFenceControlRuntime')

describe('controller transition and heartbeat overlap', () => {
  it('renews while a guarded CAS is pending without losing controller ownership', async () => {
    let finish
    let renewals = 0
    const lease = {
      acquire: async () => 1,
      renew: async () => { renewals++ },
      release: async () => {}
    }
    const store = {
      read: async () => ({ record: { phase: 'open', epoch: 0, generation: null } }),
      transitionWithLease: () => new Promise(resolve => { finish = resolve })
    }
    const control = createWriteFenceControlRuntime(lease, store, 'controller', 30000, 1000)
    try {
      await control.start()
      const transition = control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
      await control.heartbeat.tick()
      assert.strictEqual(renewals, 1)
      assert.strictEqual(control.status().phase, 'active')
      finish({ phase: 'draining' })
      assert.deepStrictEqual(await transition, { phase: 'draining' })
      await control.close()
    } finally { control.heartbeat.stop() }
  })

  it('fails closed if renewal fails during a pending transition', async () => {
    let finish
    const lease = {
      acquire: async () => 1,
      renew: async () => { throw new Error('lease lost') },
      release: async () => {}
    }
    const store = {
      read: async () => ({ record: { phase: 'open', epoch: 0, generation: null } }),
      transitionWithLease: () => new Promise(resolve => { finish = resolve })
    }
    const control = createWriteFenceControlRuntime(lease, store, 'controller', 30000, 1000)
    await control.start()
    const transition = control.transition({ type: 'begin', epoch: 1, generation: 'g1' })
    await control.heartbeat.tick()
    assert.strictEqual(control.status().phase, 'lost')
    finish({ phase: 'draining' })
    await assert.rejects(transition, /interrupted/)
    assert.strictEqual(control.heartbeat.timer, null)
  })
})
