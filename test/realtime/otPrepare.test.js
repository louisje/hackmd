/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const Server = require('../../lib/ot/server')
const TextOperation = require('../../lib/ot/text-operation')
const WrappedOperation = require('../../lib/ot/wrapped-operation')
const op = suffix => new WrappedOperation(TextOperation.fromJSON([4, suffix]), null)

describe('OT prepared operation', () => {
  it('does not mutate until commit and rejects stale or foreign preparations', () => {
    const server = new Server('BASE', [])
    const a = server.prepareOperation(0, op('-A'))
    const b = server.prepareOperation(0, op('-B'))
    assert.equal(server.document, 'BASE')
    assert.equal(server.operations.length, 0)
    assert.throws(() => new Server('BASE', []).commitPreparedOperation(a), /stale/)
    server.commitPreparedOperation(a)
    assert.equal(server.document, 'BASE-A')
    assert.throws(() => server.commitPreparedOperation(b), /stale/)
    assert.throws(() => server.commitPreparedOperation(a), /stale/)
    const transformed = server.prepareOperation(0, op('-B'))
    assert.deepEqual(transformed.operation.wrapped.toJSON(), [4, '-B', 2])
    server.commitPreparedOperation(transformed)
    assert.equal(server.document, 'BASE-B-A')
    assert.equal(server.operations.length, 2)
  })
  it('preserves synchronous receiveOperation and rejects invalid revisions', () => {
    const server = new Server('BASE', [])
    assert.throws(() => server.prepareOperation(0.5, op('-A')), /revision/)
    assert.throws(() => server.prepareOperation(1, op('-A')), /revision/)
    assert.ok(server.receiveOperation(0, op('-A')))
    assert.equal(server.document, 'BASE-A')
  })
})
