/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { inspectWriteFenceComplete } = require('../lib/writeFenceCompleteGuard')

function fixture () {
  const participants = [{ podUID: 'a', processBootID: 'boot-a' }]
  const record = { epoch: 7, generation: 'g1', phase: 'releasing' }
  const state = { phase: 'active' }
  const control = { status: () => state, store: { read: async () => ({ record }) } }
  const membership = { list: async () => participants }
  return { participants, record, state, control, membership }
}

describe('read-only complete preflight', () => {
  it('reports releasing state but never authorizes complete', async () => {
    const f = fixture()
    const result = await inspectWriteFenceComplete(f.control, f.participants, f.membership, 'g1', 7)
    assert.strictEqual(result.completeAuthorized, false)
    assert.strictEqual(f.record.phase, 'releasing')
  })

  it('rejects non-releasing states, wrong epoch and generation', async () => {
    for (const change of [{ phase: 'open' }, { phase: 'frozen' }, { epoch: 8 }, { generation: 'g2' }]) {
      const f = fixture()
      Object.assign(f.record, change)
      await assert.rejects(inspectWriteFenceComplete(f.control, f.participants, f.membership, 'g1', 7), /not releasing/)
    }
  })

  it('rejects lost lease and membership mismatch', async () => {
    const f = fixture()
    f.state.phase = 'lost'
    await assert.rejects(inspectWriteFenceComplete(f.control, f.participants, f.membership, 'g1', 7), /lease/)
    f.state.phase = 'active'
    f.membership.list = async () => [{ podUID: 'a', processBootID: 'other' }]
    await assert.rejects(inspectWriteFenceComplete(f.control, f.participants, f.membership, 'g1', 7), /membership/)
  })

  it('rejects lease loss or membership change during durable read', async () => {
    const f = fixture()
    f.control.store.read = async () => {
      f.state.phase = 'lost'
      return { record: f.record }
    }
    await assert.rejects(inspectWriteFenceComplete(f.control, f.participants, f.membership, 'g1', 7), /lease lost/)
    const g = fixture()
    g.control.store.read = async () => {
      g.membership.list = async () => [{ podUID: 'b', processBootID: 'boot-b' }]
      return { record: g.record }
    }
    await assert.rejects(inspectWriteFenceComplete(g.control, g.participants, g.membership, 'g1', 7), /membership changed/)
  })
})
