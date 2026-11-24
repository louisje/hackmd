/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const mock = require('mock-require')
const { WriteDrainGate } = require('../../lib/writeDrainGate')
const { WriteDrainCoordinator } = require('../../lib/writeDrainCoordinator')
const { UpdateDirtyNoteJob } = require('../../lib/realtime/realtimeUpdateDirtyNoteJob')
const { makeMockSocket, removeModuleFromRequireCache } = require('./utils')

describe('realtime disconnect write drain', () => {
  let realtime
  let gate
  let socket
  let note

  beforeEach(() => {
    gate = new WriteDrainGate()
    mock('../../lib/writeDrain', { writeDrainGate: gate })
    mock('../../lib/logger', { error: () => {} })
    mock('../../lib/history', {})
    mock('../../lib/models', { Revision: { saveAllNotesRevision: () => {} } })
    mock('../../lib/config', {})
    removeModuleFromRequireCache('../../lib/realtime/realtime')
    realtime = require('../../lib/realtime/realtime')
    socket = makeMockSocket()
    socket.noteId = 'disconnect-note'
    note = { id: socket.noteId, server: { isDirty: true, document: 'unsaved', operations: [] }, users: { [socket.id]: {} }, socks: [socket] }
    realtime.notes[note.id] = note
    realtime.users[socket.id] = {}
    realtime.emitOnlineUsers = () => {}
  })

  afterEach(() => {
    realtime.disconnectProcessQueue.stop()
    realtime.updateDirtyNoteJob.stop()
    realtime.saveRevisionJob.stop()
    removeModuleFromRequireCache('../../lib/realtime/realtime')
    mock.stopAll()
  })

  it('tracks delayed disconnect persistence until callback completes', async () => {
    let finishSave
    realtime.updateNote = (n, cb) => { finishSave = cb }
    realtime.queueForDisconnect(socket)
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(typeof finishSave, 'function')
    assert.strictEqual(gate.status().activeWrites, 1)
    finishSave(null, note)
    await gate.waitForIdle()
    assert.strictEqual(realtime.notes[note.id], undefined)
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('retains dirty note and unresolved marker when disconnect save returns null', async () => {
    realtime.updateNote = (n, cb) => cb(null, null)
    realtime.queueForDisconnect(socket)
    await gate.waitForIdle()
    assert.strictEqual(realtime.notes[note.id], note)
    assert.strictEqual(note.server.isDirty, true)
    gate.begin('g1')
    assert(gate.status().unresolvedErrors.includes('disconnect:' + note.id))
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })

  it('does not persist a dirty note from a disconnect admitted after drain', async () => {
    let saves = 0
    realtime.updateNote = () => { saves++ }
    gate.begin('g1')
    realtime.queueForDisconnect(socket)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.strictEqual(saves, 0)
    assert.strictEqual(realtime.notes[note.id], note)
    assert.strictEqual(note.server.isDirty, true)
  })

  it('waits for queued disconnect persistence before coordinator flush', async () => {
    let finishSave
    let flushes = 0
    realtime.updateNote = (n, cb) => { finishSave = cb }
    const dirtyJob = {
      waitForInFlight: async () => {},
      flushDirtyNotes: async () => { flushes++ },
      getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 })
    }
    const revisionJob = {
      waitForInFlight: async () => {},
      flushRevisions: async () => {},
      getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
    }
    const coordinator = new WriteDrainCoordinator(gate, dirtyJob, revisionJob)
    realtime.queueForDisconnect(socket)
    const draining = coordinator.drain('g1')
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(typeof finishSave, 'function')
    assert.strictEqual(flushes, 0)
    finishSave(null, note)
    await draining
    assert.strictEqual(flushes, 1)
    assert.strictEqual(gate.status().phase, 'frozen')
  })

  it('cleans bookkeeping synchronously after drain begins', () => {
    gate.begin('g1')
    realtime.queueForDisconnect(socket)
    assert.strictEqual(realtime.users[socket.id], undefined)
    assert.strictEqual(note.users[socket.id], undefined)
    assert.strictEqual(note.server.isDirty, true)
    assert.strictEqual(realtime.notes[note.id], note)
  })

  it('waits for a dirty updater before admitted disconnect evicts the note', async () => {
    let finishSave
    let saves = 0
    realtime.updateNote = (n, cb) => { saves++; finishSave = cb }
    realtime.emitCheck = () => {}
    const pending = realtime.updateDirtyNoteJob.updateDirtyNote(note)
    assert.strictEqual(note.server.isDirty, false)
    realtime.queueForDisconnect(socket)
    gate.begin('g1')
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.strictEqual(realtime.notes[note.id], note)
    assert.ok(note.server)
    assert.strictEqual(saves, 1)
    finishSave(null, { lastchangeAt: new Date() })
    await pending
    await gate.waitForIdle()
    assert.strictEqual(saves, 1)
    assert.strictEqual(realtime.notes[note.id], note)
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('does not evict after an overlapping dirty updater failure', async () => {
    let finishSave
    let saves = 0
    realtime.io = { to: () => ({ emit: () => {} }) }
    realtime.disconnectSocketOnNote = () => {}
    realtime.updateNote = (n, cb) => { saves++; finishSave = cb }
    const pending = realtime.updateDirtyNoteJob.updateDirtyNote(note)
    realtime.queueForDisconnect(socket)
    gate.begin('g1')
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(saves, 1)
    finishSave(new Error('db failed'))
    await assert.rejects(pending, /db failed/)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(note.server.isDirty, true)
    assert.strictEqual(realtime.notes[note.id], note)
    assert.strictEqual(saves, 2)
    finishSave(new Error('db still failed'))
    await gate.waitForIdle()
    assert.strictEqual(realtime.notes[note.id], note)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })

  it('retains a seemingly clean note while a dirty updater write is in flight', async () => {
    let finishSave
    realtime.updateNote = (n, cb) => { finishSave = cb }
    realtime.emitCheck = () => {}
    const job = new UpdateDirtyNoteJob(realtime)
    const pending = job.updateDirtyNote(note)
    assert.strictEqual(note.server.isDirty, false)
    assert.strictEqual(job.getDrainStatus().activeDirtyNoteWrites, 1)
    gate.begin('g1')
    realtime.queueForDisconnect(socket)
    assert.strictEqual(realtime.notes[note.id], note)
    assert.ok(note.server)
    finishSave(null, { lastchangeAt: new Date() })
    await pending
    await job.waitForInFlight()
    assert.strictEqual(realtime.notes[note.id], note)
    assert.strictEqual(job.isNoteClean(note.id), true)
  })

  it('reports a full disconnect queue and retains the dirty note', async () => {
    const queue = realtime.disconnectProcessQueue
    const originalMax = queue.max
    queue.max = 0
    try {
      realtime.queueForDisconnect(socket)
      await gate.waitForIdle()
      assert.ok(gate.status().persistenceErrors > 0)
      assert.deepStrictEqual(gate.status().unresolvedErrors, ['disconnect:' + note.id])
      assert.strictEqual(realtime.notes[note.id], note)
      // The failed enqueue is visible to monitoring before a new drain.
      assert.strictEqual(gate.status().phase, 'resumed')
    } finally {
      queue.max = originalMax
    }
  })

  it('flushes a dirty note retained by a full queue before freeze', async () => {
    const queue = realtime.disconnectProcessQueue
    const originalMax = queue.max
    queue.max = 0
    realtime.queueForDisconnect(socket)
    queue.max = originalMax
    await gate.waitForIdle()
    let saves = 0
    realtime.updateNote = (n, cb) => { saves++; cb(null, { lastchangeAt: new Date() }) }
    realtime.emitCheck = () => {}
    const dirtyJob = new UpdateDirtyNoteJob(realtime)
    const revisionJob = {
      waitForInFlight: async () => {},
      flushRevisions: async () => {},
      getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
    }
    const coordinator = new WriteDrainCoordinator(gate, dirtyJob, revisionJob)
    await coordinator.drain('g1')
    assert.strictEqual(saves, 1)
    assert.strictEqual(note.server.isDirty, false)
    assert.strictEqual(gate.status().phase, 'frozen')
  })

  it('refuses freeze if a retained dirty note cannot be flushed', async () => {
    const queue = realtime.disconnectProcessQueue
    const originalMax = queue.max
    queue.max = 0
    realtime.queueForDisconnect(socket)
    queue.max = originalMax
    await gate.waitForIdle()
    realtime.updateNote = (n, cb) => cb(new Error('db down'))
    realtime.io = { to: () => ({ emit: () => {} }) }
    realtime.disconnectSocketOnNote = () => {}
    const dirtyJob = new UpdateDirtyNoteJob(realtime)
    const revisionJob = {
      waitForInFlight: async () => {},
      flushRevisions: async () => {},
      getDrainStatus: () => ({ activeRevisionWrites: 0, persistenceErrors: 0 })
    }
    await assert.rejects(new WriteDrainCoordinator(gate, dirtyJob, revisionJob).drain('g1'), /dirty notes not safely flushed/)
    assert.strictEqual(note.server.isDirty, true)
    assert.strictEqual(gate.status().phase, 'draining')
  })

  it('deduplicates an already running disconnect save', async () => {
    let finishSave
    let saves = 0
    realtime.updateNote = (n, cb) => { saves++; finishSave = cb }
    realtime.queueForDisconnect(socket)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(typeof finishSave, 'function')
    realtime.queueForDisconnect(socket)
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.strictEqual(saves, 1)
    finishSave(null, note)
    await gate.waitForIdle()
    assert.strictEqual(gate.status().persistenceErrors, 0)
  })

  it('records a failed admitted disconnect save and retains the dirty note', async () => {
    realtime.updateNote = (n, cb) => cb(new Error('db unavailable'))
    realtime.queueForDisconnect(socket)
    gate.begin('g1')
    await gate.waitForIdle()
    assert.strictEqual(realtime.notes[note.id], note)
    assert.ok(gate.status().persistenceErrors > 0)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })
})
