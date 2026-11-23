/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const mock = require('mock-require')
const { WriteDrainGate } = require('../../lib/writeDrainGate')

describe('Socket.IO note mutation drain', () => {
  let gate
  let Connection
  beforeEach(() => {
    gate = new WriteDrainGate()
    mock('../../lib/writeDrain', { writeDrainGate: gate })
    mock('../../lib/config', { allowAnonymous: true, allowAnonymousEdits: true, permission: { freely: true, editable: true } })
    mock('../../lib/models', { Note: {} })
    mock('../../lib/logger', { error: () => {} })
    delete require.cache[require.resolve('../../lib/realtime/realtimeClientConnection')]
    Connection = require('../../lib/realtime/realtimeClientConnection').RealtimeClientConnection
  })
  afterEach(() => {
    mock.stopAll()
    delete require.cache[require.resolve('../../lib/realtime/realtimeClientConnection')]
  })

  function createConnection () {
    const socket = { id: 'socket1', noteId: 'note1', request: { user: { id: 'owner', logged_in: true } } }
    const connection = new Connection(socket)
    const note = { id: 'note1', owner: 'owner', permission: 'editable' }
    connection.realtime = {
      getNoteFromNotePool: () => note,
      getUserFromUserPool: () => ({ id: 'socket1' }),
      disconnectSocketOnNote: () => {}
    }
    return { connection, note }
  }

  it('waits for an admitted delete persistence before freeze', async () => {
    const { connection } = createConnection()
    let release
    let deletes = 0
    connection.destroyNote = () => { deletes++; return new Promise(resolve => { release = resolve }) }
    connection.deleteNoteEventHandler()
    gate.begin('g1')
    assert.strictEqual(deletes, 1)
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    release(1)
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('rejects new delete and permission writes after drain', async () => {
    const { connection } = createConnection()
    let writes = 0
    connection.destroyNote = async () => { writes++ }
    connection.changeNotePermission = async () => { writes++ }
    gate.begin('g1')
    connection.deleteNoteEventHandler()
    connection.permissionChangeEventHandler('freely')
    await gate.waitForIdle()
    assert.strictEqual(writes, 0)
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('tracks permission persistence and updates local state only after success', async () => {
    const { connection, note } = createConnection()
    let release
    connection.changeNotePermission = () => new Promise(resolve => { release = resolve })
    connection.notifyPermissionChanged = () => {}
    connection.permissionChangeEventHandler('freely')
    gate.begin('g1')
    assert.strictEqual(note.permission, 'editable')
    assert.strictEqual(gate.status().activeWrites, 1)
    release()
    await gate.waitForIdle()
    assert.strictEqual(note.permission, 'freely')
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })
})
