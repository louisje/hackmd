/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const DurableRequest = require('../../lib/ot/durable-request')

describe('Durable client request', () => {
  it('preserves original wire input until matching receipt', () => {
    let id = 0
    const state = new DurableRequest(() => String(++id))
    const operation = [4, '-A']
    const original = state.begin('1', 0, operation)
    operation[0] = 6
    assert.deepEqual(state.retry(), { generation: '1', baseRevision: 0, operation: [4, '-A'], operationId: '1' })
    assert.throws(() => state.begin('1', 2, operation), /outstanding/)
    assert.throws(() => state.acknowledge({ generation: '2', operationId: '1' }), /reconciliation/)
    assert.equal(state.retry(), original)
    state.acknowledge({ generation: '1', operationId: '1' })
    assert.equal(state.begin('1', 2, operation).operationId, '2')
  })
})
