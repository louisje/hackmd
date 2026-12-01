/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteDrainGate } = require('../lib/writeDrainGate')

describe('Session Store write drain', () => {
  let instrumentSessionStore
  let createSessionRequestDrainMiddleware

  beforeEach(() => {
    // Keep the store and middleware on the same AsyncLocalStorage instance
    // after realtime tests invalidate the library module cache.
    delete require.cache[require.resolve('../lib/writeDrainSessionStore')]
    instrumentSessionStore = require('../lib/writeDrainSessionStore').instrumentSessionStore
    createSessionRequestDrainMiddleware = require('../lib/writeDrainSessionRequest').createSessionRequestDrainMiddleware
  })

  it('tracks delayed session persistence after an HTTP response', async () => {
    const gate = new WriteDrainGate()
    let finish
    const store = instrumentSessionStore({
      set (sid, data, callback) {
        const promise = new Promise(resolve => { finish = resolve })
        promise.then(() => callback(null))
        return promise
      }
    }, gate)
    let callbackDone = false
    store.set('s1', {}, err => { assert.ifError(err); callbackDone = true })
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    finish()
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
    await Promise.resolve()
    assert.strictEqual(callbackDone, true)
  })

  it('tracks callback-only session persistence until its callback fires', async () => {
    const gate = new WriteDrainGate()
    let complete
    const store = instrumentSessionStore({
      set (sid, data, callback) {
        complete = () => callback(null)
        return undefined
      }
    }, gate)
    let called = false
    store.set('s1', {}, err => { assert.ifError(err); called = true })
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    complete()
    await gate.waitForIdle()
    assert.strictEqual(called, true)
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('keeps callback-only writes admitted by an active request permit', async () => {
    const { EventEmitter } = require('events')
    const gate = new WriteDrainGate()
    let complete
    const store = instrumentSessionStore({
      touch (sid, data, callback) {
        complete = () => callback(null)
      }
    }, gate)
    const res = new EventEmitter()
    res.set = () => res
    res.status = () => res
    res.end = () => res
    createSessionRequestDrainMiddleware(gate)({}, res, () => {
      gate.begin('g1')
      store.touch('s1', {}, () => {})
    })
    assert.strictEqual(gate.status().activeWrites, 2)
    res.emit('finish')
    await Promise.resolve()
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    complete()
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('records callback-only persistence failures and prevents freeze', async () => {
    const gate = new WriteDrainGate()
    let fail
    const store = instrumentSessionStore({
      destroy (sid, callback) {
        fail = () => callback(new Error('callback DB failure'))
      }
    }, gate)
    let received
    store.destroy('s1', err => { received = err })
    gate.begin('g1')
    fail()
    await gate.waitForIdle()
    assert.match(received.message, /callback DB failure/)
    assert.strictEqual(gate.status().persistenceErrors, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })

  it('rejects session mutation during drain without calling the store', async () => {
    const gate = new WriteDrainGate()
    let writes = 0
    const store = instrumentSessionStore({
      touch () { writes++; return Promise.resolve() },
      clearExpiredSessions () { writes++; return Promise.resolve() }
    }, gate)
    gate.begin('g1')
    let error
    store.touch('s1', {}, err => { error = err })
    await new Promise(resolve => setImmediate(resolve))
    assert.match(error.message, /drain active/)
    await store.clearExpiredSessions()
    assert.strictEqual(writes, 0)
  })

  it('fails closed when a session DB write rejects', async () => {
    const gate = new WriteDrainGate()
    let failWrite
    const store = instrumentSessionStore({
      destroy () { return new Promise((resolve, reject) => { failWrite = reject }) }
    }, gate)
    const pending = store.destroy('s1')
    gate.begin('g1')
    failWrite(new Error('db failed'))
    await assert.rejects(pending, /db failed/)
    await gate.waitForIdle()
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })
})
