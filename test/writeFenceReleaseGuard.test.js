/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { inspectWriteFenceRelease } = require('../lib/writeFenceReleaseGuard')

function fixture () {
  const nodes = [{ podUID: 'pod-a', processBootID: 'boot-a' }, { podUID: 'pod-b', processBootID: 'boot-b' }]
  let phase = 'active'
  const record = { epoch: 7, generation: 'g1', phase: 'frozen' }
  const control = { status: () => ({ phase }), store: { read: async () => ({ record }) } }
  return { nodes, record, control, membership: { list: async () => nodes }, loseLease: () => { phase = 'lost' } }
}

describe('write fence release preflight', () => {
  it('inspects a stable frozen fence without changing durable state or resuming writers', async () => {
    const f = fixture()
    const result = await inspectWriteFenceRelease(f.control, f.nodes, f.membership, 'g1', 7)
    assert.strictEqual(result.readyForResumeProtocol, true)
    assert.strictEqual(result.participants, 2)
    assert.strictEqual(f.record.phase, 'frozen')
  })

  it('rejects wrong durable phase, epoch and generation', async () => {
    for (const change of [{ phase: 'releasing' }, { phase: 'open' }, { epoch: 8 }, { generation: 'old' }]) {
      const f = fixture()
      Object.assign(f.record, change)
      await assert.rejects(inspectWriteFenceRelease(f.control, f.nodes, f.membership, 'g1', 7), /not frozen/)
    }
  })

  it('rejects missing or changed membership', async () => {
    const f = fixture()
    f.membership.list = async () => [f.nodes[0]]
    await assert.rejects(inspectWriteFenceRelease(f.control, f.nodes, f.membership, 'g1', 7), /membership mismatch/)
  })

  it('rejects lost controller lease before and during preflight', async () => {
    const f = fixture()
    f.loseLease()
    await assert.rejects(inspectWriteFenceRelease(f.control, f.nodes, f.membership, 'g1', 7), /lease is not active/)
    const g = fixture()
    g.control.store.read = async () => { g.loseLease(); return { record: g.record } }
    await assert.rejects(inspectWriteFenceRelease(g.control, g.nodes, g.membership, 'g1', 7), /lease lost/)
  })

  it('rejects membership changing after the durable fence read', async () => {
    const f = fixture()
    let calls = 0
    f.membership.list = async () => ++calls === 1 ? f.nodes : [f.nodes[0]]
    await assert.rejects(inspectWriteFenceRelease(f.control, f.nodes, f.membership, 'g1', 7), /membership changed/)
  })
})
