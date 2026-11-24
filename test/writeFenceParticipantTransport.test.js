/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceParticipantEndpoint } = require('../lib/writeFenceParticipantEndpoint')

describe('multi-operation participant transport boundary', () => {
  const identity = { podUID: 'pod-a', processBootID: 'boot-a' }
  const req = type => ({ type, generation: 'gen', epoch: 4 })
  const ack = (type) => ({ ...identity, generation: 'gen', epoch: 4, phase: type })
  it('serializes the four phases and deduplicates response-loss retries', async () => {
    const calls = []
    const participant = { ...identity }
    for (const type of ['drain', 'prepareResume', 'confirmReleasing', 'resume']) {
      participant[type] = async () => { calls.push(type); return ack(type) }
    }
    const endpoint = new WriteFenceParticipantEndpoint(participant, async peer => peer === 'lease-holder')
    await assert.rejects(endpoint.handle('lease-holder', req('resume')), /must drain first/)
    await endpoint.handle('lease-holder', req('drain'))
    await assert.rejects(endpoint.handle('lease-holder', req('resume')), /out of order/)
    for (const type of ['prepareResume', 'confirmReleasing', 'resume']) {
      assert.deepStrictEqual(await endpoint.handle('lease-holder', req(type)), ack(type))
      assert.deepStrictEqual(await endpoint.handle('lease-holder', req(type)), ack(type))
    }
    assert.deepStrictEqual(calls, ['drain', 'prepareResume', 'confirmReleasing', 'resume'])
    await assert.rejects(endpoint.handle('other', req('resume')), /unauthorized/)
  })

  it('rejects forged identity and caches the failed phase', async () => {
    let calls = 0
    const endpoint = new WriteFenceParticipantEndpoint({
      ...identity,
      drain: async () => { calls++; return { ...ack('frozen'), podUID: 'forged' } }
    }, async () => true)
    await assert.rejects(endpoint.handle({}, req('drain')), /ACK identity mismatch/)
    await assert.rejects(endpoint.handle({}, req('drain')), /ACK identity mismatch/)
    assert.strictEqual(calls, 1)
  })

  it('allows a new higher epoch only after a completed resume', async () => {
    const participant = { ...identity }
    for (const type of ['drain', 'prepareResume', 'confirmReleasing', 'resume']) {
      participant[type] = async (generation, epoch) => ({ ...identity, generation, epoch, phase: type })
    }
    const endpoint = new WriteFenceParticipantEndpoint(participant, async () => true)
    await endpoint.handle({}, req('drain'))
    await assert.rejects(endpoint.handle({}, { ...req('drain'), epoch: 5 }), /conflict/)
    for (const type of ['prepareResume', 'confirmReleasing', 'resume']) await endpoint.handle({}, req(type))
    await endpoint.handle({}, { ...req('drain'), generation: 'next', epoch: 5 })
    await assert.rejects(endpoint.handle({}, req('drain')), /conflict/)
  })
})
