/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const mock = require('mock-require')
const { WriteDrainGate } = require('../lib/writeDrainGate')

describe('GET note auto-creation local drain', () => {
  let gate
  let create
  let controller
  let writes

  beforeEach(() => {
    gate = new WriteDrainGate()
    writes = 0
    create = async () => { writes++; return { id: 'n1', alias: 'new', content: '' } }
    mock('../lib/config', { allowAnonymous: true, allowFreeURL: true, forbiddenNoteIDs: [], serverURL: 'http://localhost' })
    mock('../lib/logger', { error: () => {} })
    mock('../lib/models', { Note: {
      parseNoteIdAsync: async () => 'n1',
      findOne: async () => null,
      create: (...args) => create(...args),
      encodeNoteId: id => id
    } })
    mock('../lib/response', {
      newCheckViewPermission: () => true,
      responseCodiMD: () => {},
      errorForbidden: () => {},
      errorNotFound: () => {},
      errorInternalError: () => {}
    })
    mock('../lib/history', { updateHistory: async () => {}, historyDelete: () => {} })
    mock('../lib/note/noteActions', {})
    mock('../lib/realtime/realtime', {})
    mock('../lib/writeDrain', { writeDrainGate: gate })
    delete require.cache[require.resolve('../lib/note')]
    controller = require('../lib/note')
  })

  afterEach(() => {
    mock.stopAll()
    delete require.cache[require.resolve('../lib/note')]
  })

  function request () {
    return { params: { noteId: 'new' }, isAuthenticated: () => false }
  }

  function response () {
    return {
      set (key, value) { this.header = [key, value]; return this },
      status (code) { this.statusCode = code; return this },
      end (body) { this.body = body; return this },
      redirect (url) { this.redirectUrl = url; return this }
    }
  }

  it('rejects GET auto-creation during drain', async () => {
    gate.begin('g1')
    const res = response()
    await controller.showNote(request(), res)
    assert.strictEqual(res.statusCode, 503)
    assert.strictEqual(writes, 0)
  })

  it('tracks in-flight GET creation until its promise settles', async () => {
    let finish
    create = () => new Promise(resolve => { finish = () => resolve({ id: 'n1', alias: 'new' }) })
    const res = response()
    const pending = controller.showNote(request(), res)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(typeof finish, 'function')
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    finish()
    await pending
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })
})
