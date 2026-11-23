/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const http = require('http')
const express = require('express')
const session = require('express-session')
const { WriteDrainGate } = require('../lib/writeDrainGate')
const { instrumentSessionStore } = require('../lib/writeDrainSessionStore')
const { createSessionRequestDrainMiddleware } = require('../lib/writeDrainSessionRequest')

function request (port) {
  return new Promise((resolve, reject) => {
    http.get({ port, path: '/' }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    }).on('error', reject)
  })
}

describe('express-session write drain integration', () => {
  let server
  afterEach(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    server = null
  })

  it('allows an already-admitted request to finish its late session save', async () => {
    const gate = new WriteDrainGate()
    let releaseResponse
    let requestStarted
    const requestStartedPromise = new Promise(resolve => { requestStarted = resolve })
    let writes = 0
    class Store extends session.Store {
      set (sid, data, callback) {
        writes++
        callback(null)
        return Promise.resolve()
      }
    }
    const app = express()
    app.use(createSessionRequestDrainMiddleware(gate))
    app.use(session({ secret: 'test secret', resave: false, saveUninitialized: true, store: instrumentSessionStore(new Store(), gate) }))
    app.get('/', (req, res) => {
      const responseReady = new Promise(resolve => { releaseResponse = resolve })
      responseReady.then(() => res.end('ok'))
      requestStarted()
    })
    server = http.createServer(app)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const pendingRequest = request(server.address().port)
    await requestStartedPromise
    gate.begin('g1')
    assert.strictEqual(await request(server.address().port), 503)
    releaseResponse()
    assert.strictEqual(await pendingRequest, 200)
    await gate.waitForIdle()
    assert.strictEqual(writes, 1)
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('tracks a GET session save through the store DB promise', async () => {
    const gate = new WriteDrainGate()
    let release
    let started
    const startedPromise = new Promise(resolve => { started = resolve })
    class Store extends session.Store {
      set (sid, data, callback) {
        started()
        const pending = new Promise(resolve => { release = resolve })
        pending.then(() => callback(null))
        return pending
      }
    }
    const app = express()
    app.use(createSessionRequestDrainMiddleware(gate))
    app.use(session({ secret: 'test secret', resave: false, saveUninitialized: true, store: instrumentSessionStore(new Store(), gate) }))
    app.get('/', (req, res) => res.end('ok'))
    server = http.createServer(app)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const pendingRequest = request(server.address().port)
    await startedPromise
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 2)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    release()
    assert.strictEqual(await pendingRequest, 200)
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })
})
