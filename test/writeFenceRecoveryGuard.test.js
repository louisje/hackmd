/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { inspectWriteFenceRecovery } = require('../lib/writeFenceRecoveryGuard')
const { WriteFenceDurableController } = require('../lib/writeFenceDurableController')

const record = phase => ({ epoch: 7, phase, generation: phase === 'open' ? null : 'g1' })

describe('durable fence recovery guard', () => {
  it('permits new drain only when persisted phase is open', async () => {
    const result = await inspectWriteFenceRecovery({ read: async () => ({ record: record('open') }) })
    assert.strictEqual(result.canBeginDrain, true)
    assert.strictEqual(result.manualReconciliationRequired, false)
    assert(Object.isFrozen(result))
  })

  for (const phase of ['draining', 'frozen', 'releasing', 'failed']) {
    it('requires manual reconciliation after restart in ' + phase, async () => {
      const result = await inspectWriteFenceRecovery({ read: async () => ({ record: record(phase) }) })
      assert.strictEqual(result.canBeginDrain, false)
      assert.strictEqual(result.manualReconciliationRequired, true)
      let blocked = false
      const control = {
        start: async () => record(phase),
        store: { read: async () => ({ record: record(phase) }) },
        failClosed: () => { blocked = true },
        transition: async () => { throw new Error('unexpected transition') }
      }
      const controller = new WriteFenceDurableController(control, [{}], { list: async () => [] })
      await assert.rejects(controller.start(), /manual reconciliation/)
      assert.strictEqual(blocked, true)
    })
  }

  it('fails closed when durable state is unavailable or invalid', async () => {
    await assert.rejects(inspectWriteFenceRecovery({ read: async () => { throw new Error('db offline') } }), /db offline/)
    await assert.rejects(inspectWriteFenceRecovery({ read: async () => ({ record: { phase: 'open' } }) }), /invalid durable/)
  })
})
