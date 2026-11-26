/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const vm = require('vm')
const fs = require('fs')
const DurableRequest = require('../../lib/ot/durable-request')

describe('Durable Socket.IO adapter', () => {
  it('retries original input and acknowledges only a matching receipt', () => {
    const context = { ot: {} }
    vm.runInNewContext(fs.readFileSync(require.resolve('../../public/vendor/ot/socketio-adapter.js'), 'utf8'), context)
    const handlers = {}
    const sent = []
    const socket = { on: (event, handler) => { handlers[event] = handler }, emit: (...args) => sent.push(args) }
    const adapter = new context.ot.SocketIOAdapter(socket, new DurableRequest(() => 'id-1'))
    const acks = []
    const conflicts = []
    adapter.registerCallbacks({ ack: revision => acks.push(revision), durable_conflict: err => conflicts.push(err.message) })
    assert.equal(adapter.setGeneration('1'), true)
    adapter.sendOperation(0, [4, '-A'], null)
    adapter.sendOperation(1, [6, '-A'], null)
    assert.equal(JSON.stringify(sent[0]), JSON.stringify(sent[1]))
    handlers.ack(2)
    assert.deepEqual(acks, [])
    assert.equal(adapter.setGeneration('2'), false)
    handlers.operation_receipt({ operationId: 'wrong', generation: '1', revision: 2 })
    assert.equal(conflicts.length, 2)
    handlers.operation_receipt({ operationId: 'id-1', generation: '1', revision: 2 })
    assert.deepEqual(acks, [2])
    assert.equal(adapter.durable.pending, null)
  })
})
