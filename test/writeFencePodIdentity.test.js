/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createWriteFencePodIdentity, getWriteFencePodIdentity } = require('../lib/writeFencePodIdentity')

const podUID = '11111111-2222-4333-8444-555555555555'

describe('write fence Kubernetes process identity', () => {
  it('uses pod UID from deployment environment and a fresh process boot ID', () => {
    const first = createWriteFencePodIdentity({ HACKMD_POD_UID: podUID }, () => 'boot-1')
    const second = createWriteFencePodIdentity({ HACKMD_POD_UID: podUID }, () => 'boot-2')
    assert.deepStrictEqual(first, { podUID, processBootID: 'boot-1' })
    assert.notStrictEqual(first.processBootID, second.processBootID)
    assert(Object.isFrozen(first))
  })

  it('rejects absent or invalid pod UID and invalid boot ID', () => {
    assert.throws(() => createWriteFencePodIdentity({}), /HACKMD_POD_UID/)
    assert.throws(() => createWriteFencePodIdentity({ HACKMD_POD_UID: 'pod-a' }), /HACKMD_POD_UID/)
    assert.throws(() => createWriteFencePodIdentity({ HACKMD_POD_UID: podUID }, () => ''), /boot ID/)
  })

  it('reuses the same identity throughout the process', () => {
    const previous = process.env.HACKMD_POD_UID
    try {
      process.env.HACKMD_POD_UID = podUID
      const first = getWriteFencePodIdentity()
      process.env.HACKMD_POD_UID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      assert.strictEqual(getWriteFencePodIdentity(), first)
    } finally {
      if (previous === undefined) delete process.env.HACKMD_POD_UID
      else process.env.HACKMD_POD_UID = previous
    }
  })
})
