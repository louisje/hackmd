/* eslint-env mocha */
'use strict'

const assert = require('assert').strict
const { createNoteRouteResolver } = require('../../lib/realtime/noteRouting')

describe('Note routing discovery', () => {
  const identity = { podUID: 'a', processBootID: 'a1' }
  const owner = { podUID: 'b', processBootID: 'b1', generation: '2' }
  const inventory = { metadata: { resourceVersion: '1' }, items: [{ metadata: { namespace: 'test', uid: 'b' }, status: { phase: 'Running', podIP: '10.0.0.2' } }] }
  const make = (resolveOwner, listPods = async () => inventory) => createNoteRouteResolver({ authority: { resolveOwner }, identity, listPods, namespace: 'test', port: 3443 })
  it('does not discover a Pod for unclaimed or local notes', async () => {
    const unexpected = () => { throw Error('unexpected discovery') }
    assert.deepEqual(await make(async () => null, unexpected)('note', 7), { kind: 'unclaimed' })
    const local = { ...identity, generation: '1' }
    assert.deepEqual(await make(async () => local, unexpected)('note', 7), { kind: 'local', owner: local })
  })
  it('resolves exact remote authority through trusted inventory', async () => {
    assert.deepEqual(await make(async () => owner)('note', 7), { kind: 'remote', owner, origin: 'https://10.0.0.2:3443' })
  })
  it('rejects missing or terminating Pods', async () => {
    await assert.rejects(make(async () => owner, async () => ({ ...inventory, items: [] }))('note', 7), /unavailable/)
    const pod = inventory.items[0]
    await assert.rejects(make(async () => owner, async () => ({ ...inventory, items: [{ ...pod, metadata: { ...pod.metadata, deletionTimestamp: 'now' } }] }))('note', 7), /unavailable/)
  })
  it('rejects authority changes during discovery', async () => {
    let calls = 0
    await assert.rejects(make(async () => ++calls === 1 ? owner : { ...owner, generation: '3' })('note', 7), /route changed/)
  })
})
