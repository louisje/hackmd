/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const Server = require('../../lib/ot/server')
const TextOperation = require('../../lib/ot/text-operation')
const WrappedOperation = require('../../lib/ot/wrapped-operation')
const { WriteDrainGate } = require('../../lib/writeDrainGate')
const { NoteOperationQueue } = require('../../lib/realtime/noteOperationQueue')
const { createDurableOperation } = require('../../lib/realtime/noteDurableOperation')
const request = suffix => ({ baseRevision: 0, operation: new WrappedOperation(TextOperation.fromJSON([4, suffix]), null) })

describe('Durable OT acceptance', () => {
  it('publishes only after durable commit and transforms queued operations', async () => {
    const server = new Server('BASE', [])
    const queue = new NoteOperationQueue(new WriteDrainGate())
    let release
    const barrier = new Promise(resolve => { release = resolve })
    const events = []
    const accept = createDurableOperation({ queue,
      server,
      append: async (req, prepared, revision) => {
        if (revision === 1) await barrier
        events.push(['commit', revision, prepared.document])
      },
      publish: (req, prepared, revision) => events.push(['ack', revision, server.document]) })
    const a = accept(request('-A'))
    const b = accept(request('-B'))
    await Promise.resolve()
    assert.equal(server.document, 'BASE')
    assert.deepEqual(events, [])
    release()
    assert.deepEqual(await Promise.all([a, b]), [1, 2])
    assert.deepEqual(events, [['commit', 1, 'BASE-A'], ['ack', 1, 'BASE-A'], ['commit', 2, 'BASE-B-A'], ['ack', 2, 'BASE-B-A']])
  })
  it('returns a committed receipt without transforming or broadcasting again', async () => {
    const server = new Server('BASE', [])
    const queue = new NoteOperationQueue(new WriteDrainGate())
    const receipts = []
    const accept = createDurableOperation({
      queue,
      server,
      lookupReceipt: async () => ({ generation: '1', revision: 7 }),
      onReceipt: (request, receipt) => receipts.push(receipt),
      append: () => assert.fail('duplicate append'),
      publish: () => assert.fail('duplicate broadcast')
    })
    assert.equal(await accept(request('-A')), 7)
    assert.deepEqual(receipts, [{ generation: '1', revision: 7 }])
    assert.equal(server.document, 'BASE')
    assert.equal(server.operations.length, 0)
  })
  it('does not mutate or publish after persistence failure', async () => {
    const server = new Server('BASE', [])
    const queue = new NoteOperationQueue(new WriteDrainGate())
    let published = false
    const accept = createDurableOperation({ queue, server, append: async () => { throw new Error('commit failed') }, publish: () => { published = true } })
    await assert.rejects(accept(request('-A')), /commit failed/)
    await assert.rejects(accept(request('-B')), /commit failed/)
    assert.equal(server.document, 'BASE')
    assert.equal(server.operations.length, 0)
    assert.equal(published, false)
  })
})
