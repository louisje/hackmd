/* eslint-env node, mocha */
'use strict'
const assert = require('assert')
const { DeferredAuthors } = require('../lib/writeFenceDeferredAuthors')
describe('deferred author intents', () => {
  it('deduplicates and resolves only after persistence', async () => {
    const queue = new DeferredAuthors()
    queue.remember('a', { color: 'red' })
    queue.remember('a', { color: 'blue' })
    const events = []
    const run = async fn => fn()
    await queue.flush(run, async (intent, runner) => runner(() => events.push(intent.color)), key => events.push(key))
    assert.deepStrictEqual(events, ['red', 'a'])
    await queue.flush(run, () => assert.fail(), () => assert.fail())
  })
  it('retains failed intent and does not replay without scope', async () => {
    const queue = new DeferredAuthors()
    queue.remember('a', {})
    await queue.flush(null, () => assert.fail(), () => assert.fail())
    await assert.rejects(queue.flush(async () => {}, async () => { throw new Error('failed') }, () => assert.fail()), /failed/)
    assert.strictEqual(queue.pending.size, 1)
  })
})
