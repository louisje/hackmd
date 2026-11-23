/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { EventEmitter } = require('events')
const mock = require('mock-require')
const sinon = require('sinon')
const { WriteDrainGate } = require('../lib/writeDrainGate')

function setup (options = {}) {
  const gate = new WriteDrainGate()
  let parse
  let complete
  let uploads = 0
  const unlinked = []
  const router = { post (path, handler) { this.handler = handler } }
  const res = new EventEmitter()
  res.destroyed = false
  res.headersSent = false
  res.set = () => res
  res.status = code => { res.statusCode = code; return res }
  res.end = message => { res.message = message; res.headersSent = true; return res }
  res.send = value => { res.body = value; res.headersSent = true; return res }
  mock('express', { Router: () => router })
  mock('formidable', { IncomingForm: class { parse (req, callback) { parse = callback } } })
  mock('read-chunk', { sync: () => Buffer.from('89504e470d0a1a0a00000000', 'hex') })
  mock('image-type', () => ({ mime: 'image/png' }))
  mock('mime-types', { lookup: () => 'image/png' })
  mock('../lib/config', { allowedUploadMimeTypes: ['image/png'], imageUploadType: 'filesystem', debug: false })
  mock('../lib/logger', { error: () => {}, info: () => {} })
  mock('../lib/response', { errorForbidden: (req, res) => res.status(403).end('forbidden') })
  mock('../lib/writeDrain', { writeDrainGate: gate })
  mock('../lib/imageRouter/filesystem', { uploadImage (filepath, callback) {
    uploads++
    if (options.throwProvider) throw new Error('provider synchronous failure')
    complete = callback
  } })
  mock('fs', Object.assign({}, require('fs'), { unlink: (path, callback) => { unlinked.push(path); callback(null) } }))
  delete require.cache[require.resolve('../lib/imageRouter')]
  require('../lib/imageRouter')
  router.handler({}, res)
  return {
    gate,
    res,
    parseUpload: () => parse(null, {}, { image: { filepath: '/tmp/test.png' } }),
    finishUpload: (err, url) => complete(err, url),
    getUploads: () => uploads,
    unlinked,
    parseResult: (err, files) => parse(err, {}, files)
  }
}

describe('upload provider detached drain', () => {
  afterEach(() => {
    mock.stopAll()
    delete require.cache[require.resolve('../lib/imageRouter')]
  })

  it('cleans all temporary uploads when Formidable parsing fails', () => {
    const state = setup()
    state.parseResult(new Error('parse failed'), { image: { filepath: '/tmp/a.png' }, extra: [{ filepath: '/tmp/b.png' }] })
    assert.deepStrictEqual(state.unlinked, ['/tmp/a.png', '/tmp/b.png'])
    assert.strictEqual(state.res.statusCode, 403)
    assert.strictEqual(state.getUploads(), 0)
  })

  it('handles absent files without dereferencing them', () => {
    const state = setup()
    state.parseResult(new Error('parse failed'), undefined)
    assert.strictEqual(state.res.statusCode, 403)
    assert.strictEqual(state.getUploads(), 0)
  })

  it('keeps provider persistence active after client disconnect', async () => {
    const state = setup()
    state.parseUpload()
    assert.strictEqual(state.getUploads(), 1)
    state.res.destroyed = true
    state.res.emit('close')
    state.gate.begin('g1')
    assert.strictEqual(state.gate.status().activeWrites, 1)
    assert.throws(() => state.gate.freeze('g1'), /not safely drained/)
    state.finishUpload(null, 'uploaded')
    await state.gate.waitForIdle()
    assert.strictEqual(state.gate.freeze('g1').phase, 'frozen')
    assert.strictEqual(state.res.body, undefined)
  })

  it('rejects provider writes that start after drain', async () => {
    const state = setup()
    state.gate.begin('g1')
    state.parseUpload()
    assert.strictEqual(state.getUploads(), 0)
    assert.strictEqual(state.res.statusCode, 503)
    assert.strictEqual(state.gate.freeze('g1').phase, 'frozen')
  })

  it('marks callback timeout unsafe without releasing unresolved remote upload', async () => {
    const clock = sinon.useFakeTimers()
    try {
      const state = setup()
      state.parseUpload()
      state.gate.begin('g1')
      clock.tick(60000)
      assert.strictEqual(state.res.statusCode, 504)
      assert.strictEqual(state.gate.status().activeWrites, 1)
      assert.strictEqual(state.gate.status().persistenceErrors, 1)
      assert.throws(() => state.gate.freeze('g1'), /not safely drained/)
      state.finishUpload(null, 'late-upload')
      await state.gate.waitForIdle()
      assert.strictEqual(state.gate.status().activeWrites, 0)
      assert.throws(() => state.gate.freeze('g1'), /not safely drained/)
    } finally {
      clock.restore()
    }
  })

  it('tracks synchronous provider failure and cleans up its watchdog', async () => {
    const clock = sinon.useFakeTimers()
    try {
      const state = setup({ throwProvider: true })
      state.parseUpload()
      await Promise.resolve()
      assert.strictEqual(state.gate.status().activeWrites, 0)
      assert.strictEqual(state.gate.status().persistenceErrors, 1)
      assert.strictEqual(state.res.statusCode, 500)
      assert.strictEqual(clock.countTimers(), 0)
    } finally {
      clock.restore()
    }
  })

  it('does not mistake an HTTP send error for provider persistence failure', async () => {
    const state = setup()
    state.parseUpload()
    state.res.send = () => { throw new Error('socket failed') }
    state.gate.begin('g1')
    state.finishUpload(null, 'stored')
    await state.gate.waitForIdle()
    assert.strictEqual(state.gate.status().persistenceErrors, 0)
    assert.strictEqual(state.gate.freeze('g1').phase, 'frozen')
  })

  it('records provider failure even after client disconnect', async () => {
    const state = setup()
    state.parseUpload()
    state.res.destroyed = true
    state.gate.begin('g1')
    state.finishUpload(new Error('remote upload failed'))
    await state.gate.waitForIdle()
    assert.strictEqual(state.gate.status().persistenceErrors, 1)
    assert.throws(() => state.gate.freeze('g1'), /not safely drained/)
  })
})
