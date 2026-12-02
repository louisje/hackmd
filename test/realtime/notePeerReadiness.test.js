/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { observeReadyPods } = require('../../lib/realtime/notePeerReadiness')

describe('Note peer readiness observation', () => {
  const pod = uid => ({
    metadata: { uid, namespace: 'test', name: 'same-slot' },
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True', lastTransitionTime: '2020-01-01T00:00:00Z' }], containerStatuses: [{ name: 'codimd', ready: true, state: { running: { startedAt: '2020-01-01T00:00:00Z' } } }] }
  })
  const inventory = items => ({ metadata: { resourceVersion: '123' }, items })
  it('accepts an old Ready transition in a fresh observation and binds the exact UID', async () => {
    const result = await observeReadyPods(async () => inventory([pod('new-uid')]), 'test')
    assert.deepEqual(result.pods.map(p => p.metadata.uid), ['new-uid'])
    assert.equal(result.fresh(), true)
  })
  it('expires observations at the monotonic freshness boundary', async () => {
    let now = 0
    const result = await observeReadyPods(async () => inventory([pod('a')]), 'test', { now: () => now })
    now = 2999
    assert.equal(result.fresh(), true)
    now = 3000
    assert.equal(result.fresh(), false)
  })
  it('rejects a delayed observation', async () => {
    let now = 0
    await assert.rejects(observeReadyPods(async () => { now = 3000; return inventory([pod('a')]) }, 'test', { now: () => now }), /stale/)
  })
  it('rejects duplicate UID and incomplete inventory', async () => {
    await assert.rejects(observeReadyPods(async () => inventory([pod('a'), pod('a')]), 'test'), /identity/)
    await assert.rejects(observeReadyPods(async () => ({ items: [] }), 'test'), /incomplete/)
    await assert.rejects(observeReadyPods(async () => ({ ...inventory([]), metadata: { resourceVersion: '1', continue: 'next' } }), 'test'), /incomplete/)
  })
  it('excludes terminating, nonready and invalid container observations', async () => {
    const a = pod('a'); a.metadata.deletionTimestamp = '2026-01-01'
    const b = pod('b'); b.status.conditions.push({ type: 'Ready', status: 'False' })
    const c = pod('c'); c.status.containerStatuses[0].state.running.startedAt = 'invalid'
    const result = await observeReadyPods(async () => inventory([a, b, c]), 'test')
    assert.deepEqual(result.pods, [])
  })
})
