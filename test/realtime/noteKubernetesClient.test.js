/* eslint-env mocha */
/* global AbortController */
'use strict'

const assert = require('assert').strict
const http = require('http')
const { createPodInventoryClient } = require('../../lib/realtime/noteKubernetesClient')

describe('Kubernetes inventory cancellation', () => {
  it('aborts a live HTTP request and closes its socket', async () => {
    let received, disconnected
    const requestSeen = new Promise(resolve => { received = resolve })
    const socketClosed = new Promise(resolve => { disconnected = resolve })
    const server = http.createServer((req, res) => {
      res.on('close', disconnected)
      received()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const controller = new AbortController()
    try {
      const list = createPodInventoryClient({ namespace: 'test', selector: 'app=test', host: '127.0.0.1', port: server.address().port, ca: 'fixture', readToken: async () => 'fixture', request: http.request })
      const pending = list({ signal: controller.signal })
      const rejected = assert.rejects(pending, /abort/i)
      await requestSeen
      controller.abort()
      await rejected
      await socketClosed
    } finally {
      controller.abort()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('does not start HTTP after cancellation during token read', async () => {
    let finish
    const controller = new AbortController()
    const list = createPodInventoryClient({ namespace: 'test', selector: 'app=test', host: '127.0.0.1', ca: 'fixture', readToken: () => new Promise(resolve => { finish = resolve }), request: () => { throw new Error('unexpected HTTP') } })
    const pending = list({ signal: controller.signal })
    controller.abort()
    finish('fixture')
    await assert.rejects(pending, /abort/i)
  })
})
