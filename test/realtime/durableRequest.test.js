/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const DurableRequest = require('../../lib/ot/durable-request')

describe('Durable client request', () => {
  it('reconciles an unsent edit or committed lost ACK without dropping the buffer', () => {
    const TextOperation = require('../../lib/ot/text-operation')
    const outstanding = TextOperation.fromJSON([4, '-A'])
    const buffer = TextOperation.fromJSON([6, '-B'])
    const state = new DurableRequest(() => 'id')
    state.begin('1', 0, outstanding.toJSON())
    const local = 'BASE-A-B'
    const otState = { outstanding, buffer }
    const check = result => state.reconcile(result, 'BASE', local, otState, 0)
    assert.deepEqual(check({ generation: '2', revision: 0, str: 'BASE', receipt: null }), { committed: false, next: outstanding })
    assert.deepEqual(check({ generation: '2', revision: 0, str: 'BASE-A', receipt: { generation: '1', revision: 1 } }), { committed: true, next: buffer })
    assert.throws(() => check({ generation: '2', revision: 0, str: 'BASH', receipt: null }), /base mismatch/)
    assert.throws(() => check({ generation: '2', revision: 0, str: 'BASE-A', receipt: null }), /base mismatch/)
    assert.equal(state.pending.operationId, 'id')
  })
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
