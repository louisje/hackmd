/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createKubernetesOriginResolver } = require('../lib/writeFenceKubernetesDiscovery')

describe('write fence Kubernetes discovery', () => {
  const member = { podUID: 'a', processBootID: 'boot' }
  const pod = { metadata: { uid: 'a', namespace: 'ns' }, status: { phase: 'Running', podIP: '10.0.0.1' } }
  const resolve = (items, metadata = { resourceVersion: '1' }) => createKubernetesOriginResolver({
    namespace: 'ns',
    port: 9443,
    listPods: async () => ({ items, metadata })
  })([member])
  it('locates exact UID and rejects changed boot identity', async () => {
    const origin = await resolve([pod])
    assert.strictEqual(origin(member), 'https://10.0.0.1:9443')
    assert.throws(() => origin({ ...member, processBootID: 'new' }), /identity changed/)
  })
  it('rejects missing, deleting, duplicate and incomplete inventory', async () => {
    await assert.rejects(resolve([]), /unavailable/)
    await assert.rejects(resolve([{ ...pod, metadata: { ...pod.metadata, deletionTimestamp: 'now' } }]), /unavailable/)
    await assert.rejects(resolve([pod, pod]), /identity/)
    await assert.rejects(resolve([pod], { resourceVersion: '1', continue: 'next' }), /complete/)
  })
  it('supports IPv6 without accepting arbitrary URLs', async () => {
    const origin = await resolve([{ ...pod, status: { ...pod.status, podIP: 'fd00::1' } }])
    assert.strictEqual(origin(member), 'https://[fd00::1]:9443')
    await assert.rejects(resolve([{ ...pod, status: { ...pod.status, podIP: 'example.org' } }]), /unavailable/)
  })
})
