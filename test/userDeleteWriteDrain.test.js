/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const mock = require('mock-require')
const { WriteDrainGate } = require('../lib/writeDrainGate')

describe('GET account deletion write admission', function () {
  this.timeout(10000)
  let gate
  let destroy
  let userController

  beforeEach(() => {
    gate = new WriteDrainGate()
    destroy = () => Promise.resolve()
    mock('../lib/writeDrain', { writeDrainGate: gate })
    mock('../lib/models', { User: { findOne: async () => ({ deleteToken: 'valid', destroy: () => destroy() }) } })
    mock('../lib/config', { serverURL: 'http://localhost' })
    delete require.cache[require.resolve('../lib/user')]
    userController = require('../lib/user')
  })

  afterEach(() => {
    mock.stopAll()
    delete require.cache[require.resolve('../lib/user')]
  })

  function request () {
    return { isAuthenticated: () => true, user: { id: 'u1' }, params: { token: 'valid' } }
  }

  function response () {
    return {
      set () { return this },
      status (code) { this.statusCode = code; return this },
      json (body) { this.body = body; return this },
      redirect (url) { this.url = url }
    }
  }

  it('rejects account deletion during drain', async () => {
    let called = false
    destroy = () => { called = true; return Promise.resolve() }
    gate.begin('g1')
    const res = response()
    await userController.deleteUser(request(), res)
    assert.strictEqual(called, false)
    assert.strictEqual(res.statusCode, 503)
  })

  it('tracks an admitted deletion until persistence finishes', async () => {
    let finish
    destroy = () => new Promise(resolve => { finish = resolve })
    const res = response()
    const pending = userController.deleteUser(request(), res)
    await Promise.resolve()
    await Promise.resolve()
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    finish()
    await pending
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
    assert.strictEqual(res.url, 'http://localhost/')
  })
})
