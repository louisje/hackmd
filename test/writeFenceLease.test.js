/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceLease } = require('../lib/writeFenceLease')

function fakeAdapter () {
  let token = 0
  let owner = null
  let expired = false
  return {
    expire: () => { expired = true },
    acquire: async requested => {
      if (owner && !expired) return null
      owner = requested
      expired = false
      return ++token
    },
    renew: async (requested, candidate) => owner === requested && token === candidate && !expired,
    release: async (requested, candidate) => {
      if (owner !== requested || token !== candidate || expired) return false
      owner = null
      return true
    }
  }
}

describe('controller ownership lease contract', () => {
  it('rejects a competing owner and increases fencing token on takeover', async () => {
    const adapter = fakeAdapter()
    const lease = new WriteFenceLease(adapter)
    const first = await lease.acquire('controller-a', 1000)
    await assert.rejects(lease.acquire('controller-b', 1000), /unavailable/)
    adapter.expire()
    const second = await lease.acquire('controller-b', 1000)
    assert.ok(second > first)
    await assert.rejects(lease.renew('controller-a', first, 1000), /lost/)
    await assert.rejects(lease.release('controller-a', first), /lost/)
    await lease.renew('controller-b', second, 1000)
    await lease.release('controller-b', second)
    assert.ok(await lease.acquire('controller-a', 1000) > second)
  })

  it('rejects invalid identity and TTL', async () => {
    const lease = new WriteFenceLease(fakeAdapter())
    await assert.rejects(lease.acquire('', 1000), /valid owner/)
    await assert.rejects(lease.acquire('a', 0), /positive ttlMs/)
    await assert.rejects(lease.renew('a', 0, 1000), /invalid lease identity/)
  })
})
