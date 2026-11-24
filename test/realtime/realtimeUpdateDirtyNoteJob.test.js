/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { UpdateDirtyNoteJob } = require('../../lib/realtime/realtimeUpdateDirtyNoteJob')

describe('UpdateDirtyNoteJob drain accounting', function () {
  function setup () {
    const note = { id: 'test', server: { isDirty: true } }
    const pool = { test: note }
    const realtime = {
      getNotePool: () => pool,
      io: { to: () => ({ emit: () => {} }) },
      emitCheck: () => {},
      disconnectSocketOnNote: () => {}
    }
    return { note, realtime, job: new UpdateDirtyNoteJob(realtime) }
  }

  it('tracks in-flight writes and waits for completion', async function () {
    const { note, realtime, job } = setup()
    let finish
    realtime.updateNote = (n, cb) => { finish = cb }
    const write = job.updateDirtyNote(note)
    assert.deepStrictEqual(job.getDrainStatus(), { activeDirtyNoteWrites: 1, pendingDirtyNotes: 0 })
    let settled = false
    const waiting = job.waitForInFlight().then(() => { settled = true })
    await Promise.resolve()
    assert.strictEqual(settled, false)
    finish(null, { lastchangeAt: new Date() })
    await write
    await waiting
    assert.strictEqual(job.getDrainStatus().activeDirtyNoteWrites, 0)
  })

  it('restores dirty state on persistence failure', async function () {
    const { note, realtime, job } = setup()
    realtime.updateNote = (n, cb) => cb(new Error('db failed'))
    await assert.rejects(job.updateDirtyNote(note), /db failed/)
    assert.strictEqual(note.server.isDirty, true)
    await job.waitForInFlight()
    assert.deepStrictEqual(job.getDrainStatus(), { activeDirtyNoteWrites: 0, pendingDirtyNotes: 1 })
  })

  it('fails closed when the Note lookup returns null', async function () {
    const { note, realtime, job } = setup()
    realtime.updateNote = (n, cb) => cb(null, null)
    await assert.rejects(job.flushDirtyNotes(), /not safely flushed/)
    assert.strictEqual(note.server.isDirty, true)
    assert.deepStrictEqual(job.getDrainStatus(), { activeDirtyNoteWrites: 0, pendingDirtyNotes: 1 })
  })

  it('flushes all dirty notes and verifies zero pending writes', async function () {
    const { note, realtime, job } = setup()
    const second = { id: 'second', server: { isDirty: true } }
    realtime.getNotePool().second = second
    const saved = []
    realtime.updateNote = (n, cb) => {
      saved.push(n.id)
      cb(null, { lastchangeAt: new Date() })
    }
    assert.deepStrictEqual(await job.flushDirtyNotes(), { activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 })
    assert.deepStrictEqual(saved.sort(), ['second', 'test'])
    assert.strictEqual(note.server.isDirty, false)
    assert.strictEqual(second.server.isDirty, false)
  })

  it('passes the explicit runner only to dirty flush and preserves dirt on rejection', async () => {
    const { note, realtime, job } = setup()
    const runner = async () => { throw new Error('scope revoked') }
    realtime.updateNote = (n, cb, received) => {
      assert.strictEqual(received, runner)
      received().then(result => cb(null, result), cb)
    }
    await assert.rejects(job.flushDirtyNotes(runner), /not safely flushed/)
    assert.strictEqual(note.server.isDirty, true)
  })

  it('fails closed if a dirty note cannot be persisted', async function () {
    const { note, realtime, job } = setup()
    realtime.updateNote = (n, cb) => cb(new Error('db unavailable'))
    await assert.rejects(job.flushDirtyNotes(), /not safely flushed/)
    assert.strictEqual(note.server.isDirty, true)
  })

  it('detects a new edit arriving during persistence', async function () {
    const { note, realtime, job } = setup()
    let finish
    realtime.updateNote = (n, cb) => { finish = cb }
    const flush = job.flushDirtyNotes()
    // Flush first awaits prior in-flight writes, then schedules the write.
    await Promise.resolve()
    await Promise.resolve()
    note.server.isDirty = true
    finish(null, { lastchangeAt: new Date() })
    await assert.rejects(flush, /not safely flushed/)
  })

  it('does not submit the same note concurrently', async function () {
    const { note, realtime, job } = setup()
    let finish
    let calls = 0
    realtime.updateNote = (n, cb) => { calls++; finish = cb }
    const first = job.updateDirtyNote(note)
    const second = job.updateDirtyNote(note)
    assert.strictEqual(first, second)
    assert.strictEqual(calls, 1)
    finish(null, { lastchangeAt: new Date() })
    await first
  })
})
