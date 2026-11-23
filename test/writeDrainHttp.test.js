/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { EventEmitter } = require('events')
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { createWriteDrainHttpMiddleware } = require('../lib/writeDrainHttp')

function response () {
  const res = new EventEmitter()
  res.headers = {}
  res.set = (key, value) => { res.headers[key] = value; return res }
  res.status = code => { res.statusCode = code; return res }
  res.json = body => { res.body = body; return res }
  return res
}

describe('HTTP write drain admission', () => {
  it('tracks accepted writes through response finish', async () => {
    const gate = new WriteDrainGate()
    const middleware = createWriteDrainHttpMiddleware(gate)
    const res = response()
    let called = false
    middleware({ method: 'PUT' }, res, () => { called = true })
    assert.strictEqual(called, true)
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    res.emit('finish')
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('rejects mutating requests while draining but permits reads', () => {
    const gate = new WriteDrainGate()
    const middleware = createWriteDrainHttpMiddleware(gate)
    gate.begin('g1')
    const rejected = response()
    middleware({ method: 'POST' }, rejected, () => { throw new Error('should not pass') })
    assert.strictEqual(rejected.statusCode, 503)
    assert.strictEqual(rejected.headers['Retry-After'], '5')
    const read = response()
    let called = false
    middleware({ method: 'GET' }, read, () => { called = true })
    assert.strictEqual(called, true)
  })

  it('tracks authentication GET callbacks but not ordinary auth GET routes', async () => {
    const gate = new WriteDrainGate()
    const middleware = createWriteDrainHttpMiddleware(gate)
    const callback = response()
    middleware({ method: 'GET', path: '/auth/openid/callback' }, callback, () => {})
    assert.strictEqual(gate.status().activeWrites, 1)
    gate.begin('g1')
    const blocked = response()
    middleware({ method: 'GET', path: '/auth/github/callback/note/action' }, blocked, () => {
      throw new Error('callback must be rejected')
    })
    assert.strictEqual(blocked.statusCode, 503)
    const read = response()
    let allowed = false
    middleware({ method: 'GET', path: '/auth/github' }, read, () => { allowed = true })
    assert.strictEqual(allowed, true)
    callback.emit('finish')
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('releases request accounting once on close and finish', async () => {
    const gate = new WriteDrainGate()
    const middleware = createWriteDrainHttpMiddleware(gate)
    const res = response()
    middleware({ method: 'DELETE' }, res, () => {})
    gate.begin('g1')
    res.emit('close')
    res.emit('finish')
    await gate.waitForIdle()
    assert.strictEqual(gate.status().activeWrites, 0)
    assert.strictEqual(gate.status().persistenceErrors, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })
})
