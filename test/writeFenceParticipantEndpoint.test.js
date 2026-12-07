/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceParticipantEndpoint } = require('../lib/writeFenceParticipantEndpoint')

const request = { type: 'drain', generation: 'g1', epoch: 7 }

describe('transport-neutral participant endpoint', () => {
  it('requires authorization even for replayed requests', async () => {
    let allowed = true
    let calls = 0
    const endpoint = new WriteFenceParticipantEndpoint({ drain: async () => { calls++; return { ok: true } } },
      async peer => allowed && peer === 'controller')
    assert.deepStrictEqual(await endpoint.handle('controller', request), { ok: true })
    allowed = false
    await assert.rejects(endpoint.handle('controller', request), /unauthorized/)
    assert.strictEqual(calls, 1)
  })

  it('deduplicates concurrent and completed retries without rerunning drain', async () => {
    let calls = 0
    let finish
    const endpoint = new WriteFenceParticipantEndpoint({ drain: async () => {
      calls++
      return new Promise(resolve => { finish = resolve })
    } }, async () => true)
    const first = endpoint.handle({}, request)
    const retry = endpoint.handle({}, { ...request })
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(calls, 1)
    finish({ ok: true })
    assert.deepStrictEqual(await first, { ok: true })
    assert.deepStrictEqual(await retry, { ok: true })
    assert.deepStrictEqual(await endpoint.handle({}, request), { ok: true })
    assert.strictEqual(calls, 1)
  })

  it('rejects conflicting requests and invalid payloads', async () => {
    const endpoint = new WriteFenceParticipantEndpoint({ drain: async () => ({}) }, async () => true)
    await assert.rejects(endpoint.handle({}, { ...request, unexpected: true }), /invalid drain request/)
    await endpoint.handle({}, request)
    await assert.rejects(endpoint.handle({}, { ...request, epoch: 8 }), /conflict/)
    await assert.rejects(endpoint.handle({}, { ...request, generation: 'g2' }), /conflict/)
  })

  it('allows an exact same-epoch drain retry after a failed mutation', async () => {
    let calls = 0
    const endpoint = new WriteFenceParticipantEndpoint({ drain: async () => {
      calls++
      if (calls === 1) {
        const err = new Error('peer unavailable')
        err.retryableDrain = true
        throw err
      }
      return { ok: true }
    } }, async () => true)
    await assert.rejects(endpoint.handle({}, request), /peer unavailable/)
    assert.deepStrictEqual(await endpoint.handle({}, request), { ok: true })
    assert.strictEqual(calls, 2)
    await assert.rejects(endpoint.handle({}, { ...request, epoch: 8 }), /conflict/)
  })

  it('fails closed when authorization fails or throws', async () => {
    const endpoint = new WriteFenceParticipantEndpoint({ drain: async () => ({}) }, async () => { throw new Error('auth unavailable') })
    await assert.rejects(endpoint.handle({}, request), /auth unavailable/)
  })
})
