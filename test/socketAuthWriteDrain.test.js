/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { authorizeSocket } = require('../lib/realtime/socketAuth')
const { WriteDrainGate } = require('../lib/writeDrainGate')

describe('Socket.IO auth write drain', () => {
  it('tracks an admitted asynchronous authentication through drain', async () => {
    const gate = new WriteDrainGate()
    let finishGet
    const store = { get (id, cb) { finishGet = cb } }
    let finishDeserialize
    const passport = { deserializeUser (id, req, cb) { finishDeserialize = cb } }
    const socket = { request: { sessionID: 'session1' } }
    let nextCalls = 0
    let nextError
    authorizeSocket(store, passport, gate)(socket, err => { nextError = err; nextCalls++ })
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    finishGet(null, { passport: { user: 'user1' } })
    assert.strictEqual(gate.status().activeWrites, 1)
    finishDeserialize(null, { id: 'user1' })
    await gate.waitForIdle()
    assert.strictEqual(socket.request.user.logged_in, true)
    assert.strictEqual(nextCalls, 1)
    assert.match(nextError.message, /drain active/)
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('rejects a new authentication after drain without querying the store', () => {
    const gate = new WriteDrainGate()
    let reads = 0
    const store = { get () { reads++ } }
    gate.begin('g1')
    let failure
    authorizeSocket(store, {}, gate)({ request: { sessionID: 'session2' } }, err => { failure = err })
    assert.match(failure.message, /drain active/)
    assert.strictEqual(reads, 0)
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('settles tracked work when store lookup fails', async () => {
    const gate = new WriteDrainGate()
    let finish
    authorizeSocket({ get (id, cb) { finish = cb } }, {}, gate)({ request: { sessionID: 's' } }, () => {})
    gate.begin('g1')
    finish(new Error('store unavailable'))
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })
})
