/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const mock = require('mock-require')
const sinon = require('sinon')
const { WriteDrainGate } = require('../lib/writeDrainGate')

describe('note creation write admission', () => {
  let gate
  let create
  let updateHistory
  let response

  beforeEach(() => {
    gate = new WriteDrainGate()
    create = sinon.stub()
    updateHistory = sinon.stub()
    mock('../lib/writeDrain', { writeDrainGate: gate })
    mock('../lib/models', { Note: { create, encodeNoteId: id => id } })
    mock('../lib/history', { updateHistory })
    mock('../lib/config', { documentMaxLength: 1000, allowAnonymous: true, serverURL: 'http://localhost' })
    mock('../lib/logger', { error: () => {} })
    delete require.cache[require.resolve('../lib/response')]
    response = require('../lib/response')
  })

  afterEach(() => {
    mock.stopAll()
    sinon.restore()
    delete require.cache[require.resolve('../lib/response')]
  })

  function res () {
    return {
      set () { return this },
      status (code) { this.statusCode = code; return this },
      json (value) { this.body = value; return this },
      redirect (url) { this.url = url }
    }
  }

  it('rejects GET-triggered note creation while draining', async () => {
    gate.begin('g1')
    const result = res()
    response.newNote({ body: '', isAuthenticated: () => false }, result)
    await Promise.resolve()
    await Promise.resolve()
    assert.strictEqual(result.statusCode, 503)
    assert.strictEqual(create.callCount, 0)
  })

  it('rejects a non-text request body without creating a note', async () => {
    const result = res()
    response.newNote({ body: { content: '# note' }, isAuthenticated: () => false }, result)
    await Promise.resolve()
    assert.strictEqual(result.statusCode, 400)
    assert.deepStrictEqual(result.body, { status: 'error', message: 'Note content must be text/plain or text/markdown' })
    assert.strictEqual(create.callCount, 0)
  })

  it('waits for detached history database write after note creation', async () => {
    let finishHistory
    create.resolves({ id: 'note1' })
    updateHistory.returns(new Promise(resolve => { finishHistory = resolve }))
    const result = res()
    response.newNote({ body: '# note', isAuthenticated: () => true, user: { id: 'u1' } }, result)
    await Promise.resolve()
    await Promise.resolve()
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    finishHistory()
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
    assert.strictEqual(result.url, 'http://localhost/note1')
  })
})
