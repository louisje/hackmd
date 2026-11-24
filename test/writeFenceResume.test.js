/* eslint-env mocha */
'use strict'
const assert = require('assert')
const { createDurableResume } = require('../lib/writeFenceResume')

describe('Durable local resume', () => {
  function setup (verify) {
    const calls = []
    const local = { prepareResume: () => calls.push('prepare'), resume: () => { calls.push('resume'); return { phase: 'resumed' } } }
    const writer = { verify: async () => { calls.push('verify'); return verify() }, block: () => calls.push('block') }
    const store = { startExpiringSessions: () => calls.push('start'), stopExpiringSessions: () => calls.push('stop') }
    return { calls, resume: createDurableResume(local, writer, store) }
  }
  it('verifies the requested open epoch before local resume and cleanup', async () => {
    const { calls, resume } = setup(() => ({ phase: 'verified', epoch: 4 }))
    assert.strictEqual((await resume('g', 4)).phase, 'resumed')
    assert.deepStrictEqual(calls, ['prepare', 'verify', 'resume', 'start'])
  })
  it('keeps local admission closed on mismatch or failed verification', async () => {
    for (const verify of [() => ({ phase: 'verified', epoch: 5 }), () => { throw new Error('not open') }]) {
      const { calls, resume } = setup(verify)
      await assert.rejects(resume('g', 4))
      assert.deepStrictEqual(calls, ['prepare', 'verify', 'block', 'stop'])
    }
  })
})
