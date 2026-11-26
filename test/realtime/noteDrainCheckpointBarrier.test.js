/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { waitForNoteDrainCheckpoints } = require('../../lib/realtime/noteDrainCheckpointBarrier')

describe('global durable checkpoint barrier', () => {
  function fixture (pending, schema = { journal: true, checkpoint: true }) {
    let polls = 0
    const db = { query: async sql => sql.includes('to_regclass') ? [[schema]] : [pending(polls++) ? [{}] : []] }
    return { db, run: operation => operation({}), polls: () => polls }
  }
  it('waits for another participant to checkpoint before returning', async () => {
    const f = fixture(n => n < 2)
    await waitForNoteDrainCheckpoints(f.db, f.run, { intervalMs: 1 })
    assert.equal(f.polls(), 3)
  })
  it('fails closed on unresolved journal', async () => {
    const f = fixture(() => true)
    await assert.rejects(waitForNoteDrainCheckpoints(f.db, f.run, { timeoutMs: 5, intervalMs: 1 }), /timed out/)
  })
  it('rejects partial schema and supports legacy schema', async () => {
    const f = fixture(() => false, { journal: true, checkpoint: false })
    await assert.rejects(waitForNoteDrainCheckpoints(f.db, f.run), /partial/)
    const legacy = fixture(() => false, { journal: false, checkpoint: false })
    await waitForNoteDrainCheckpoints(legacy.db, legacy.run)
    assert.equal(legacy.polls(), 0)
  })
})
