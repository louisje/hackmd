/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { EventEmitter } = require('events')
const Editor = require('../../lib/ot/editor-socketio-server')

describe('Durable Socket.IO generation boundary', () => {
  function fixture (allowed = true) {
    const editor = new Editor('BASE', [], 'note', (_, cb) => cb(allowed))
    const socket = new EventEmitter()
    socket.join = () => {}
    let disconnects = 0
    let writes = 0
    let lookups = 0
    socket.disconnect = () => { disconnects++ }
    editor.durableGeneration = '2'
    editor.durableAccept = async () => { writes++ }
    editor.durableLookupReceipt = async request => {
      lookups++
      assert.equal(request.operationId, 'id')
      return { generation: '2', revision: 0, str: 'BASE', receipt: null }
    }
    editor.addClient(socket)
    return { socket, counts: () => [disconnects, writes, lookups] }
  }
  it('rejects stale and absent generations before acceptance', async () => {
    const { socket, counts } = fixture()
    socket.emit('operation', 0, [4, '-A'], null, 'id', '1')
    socket.emit('operation', 0, [4, '-A'], null, 'id')
    socket.emit('operation', 0, [4, '-A'], null, 'id', '2')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(counts(), [2, 1, 0])
  })
  it('queries a receipt without entering operation acceptance', async () => {
    const { socket, counts } = fixture()
    const result = await new Promise(resolve => socket.emit('reconcile_operation', { operationId: 'id', baseRevision: 0, operation: [4, '-A'] }, resolve))
    assert.deepEqual(result, { generation: '2', revision: 0, str: 'BASE', receipt: null })
    assert.deepEqual(counts(), [0, 0, 1])
  })
  it('rejects receipt lookup without edit permission', async () => {
    const { socket, counts } = fixture(false)
    const result = await new Promise(resolve => socket.emit('reconcile_operation', { operationId: 'id' }, resolve))
    assert.deepEqual(result, { rejected: true })
    assert.deepEqual(counts(), [0, 0, 0])
  })
})
