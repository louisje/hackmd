'use strict'

const config = require('../config')
const logger = require('../logger')
const moment = require('moment')

class UpdateDirtyNoteJob {
  constructor (realtime) {
    this.realtime = realtime
    this.inFlight = new Map()
  }

  start () {
    if (this.timer) return
    this.timer = setInterval(this.updateDirtyNotes.bind(this), 1000)
  }

  stop () {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  updateDirtyNotes () {
    const notes = this.realtime.getNotePool()
    Object.keys(notes).forEach((key) => {
      const note = notes[key]
      this.updateDirtyNote(note)
        .catch((err) => {
          logger.error('updateDirtyNote: updater error', err)
        })
    })
  }

  // Stopping the timer does not cancel writes already submitted to the database.
  // This is a diagnostic primitive, not a complete application write fence.
  async waitForInFlight () {
    while (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight.values()))
    }
  }

  // A single explicit flush pass. The caller must first stop admitting OT
  // edits and await all deferred callbacks; otherwise new dirt can appear.
  // Never silently retry forever or report success after failed persistence.
  async flushDirtyNotes (drainRun) {
    await this.waitForInFlight()
    const notes = this.realtime.getNotePool()
    const dirty = Object.keys(notes).filter(key => notes[key].server && notes[key].server.isDirty)
    const results = await Promise.allSettled(dirty.map(key => this.updateDirtyNote(notes[key], drainRun)))
    await this.waitForInFlight()
    const status = this.getDrainStatus()
    if (results.some(result => result.status === 'rejected') || status.activeDirtyNoteWrites || status.pendingDirtyNotes) {
      throw new Error('dirty notes not safely flushed')
    }
    return status
  }

  isNoteClean (noteId) {
    const note = this.realtime.getNotePool()[noteId]
    return !!(note && note.server && !note.server.isDirty && !this.inFlight.has(noteId))
  }

  getDrainStatus () {
    const notes = this.realtime.getNotePool()
    return {
      activeDirtyNoteWrites: this.inFlight.size,
      pendingDirtyNotes: Object.keys(notes).filter(key => notes[key].server && notes[key].server.isDirty).length
    }
  }

  updateDirtyNote (note, drainRun) {
    if (this.inFlight.has(note.id)) return this.inFlight.get(note.id)
    if (!note.server || !note.server.isDirty) return Promise.resolve()
    // Retain the dirty flag until persistence succeeds. Concurrent edits may
    // set it again while the write is pending.
    note.server.isDirty = false
    const task = this.persistDirtyNote(note, drainRun)
    this.inFlight.set(note.id, task)
    task.then(() => {
      if (this.inFlight.get(note.id) === task) this.inFlight.delete(note.id)
    }, () => {
      if (this.inFlight.get(note.id) === task) this.inFlight.delete(note.id)
    })
    return task
  }

  async persistDirtyNote (note, drainRun) {
    const notes = this.realtime.getNotePool()
    if (config.debug) logger.info('updateDirtyNote: updater found dirty note: ' + note.id)
    try {
      const _note = await this.updateNoteAsync(note, drainRun)
      // handle when note already been clean up
      if (!notes[note.id] || !notes[note.id].server) return

      if (!_note) {
        throw new Error('updateDirtyNote: note not found: ' + note.id)
      }

      note.updatetime = moment(_note.lastchangeAt).valueOf()
      this.realtime.emitCheck(note)
    } catch (err) {
      note.server.isDirty = true
      logger.error('updateDirtyNote: persistence failed: ', note.id)
      this.realtime.io.to(note.id).emit('info', {
        code: 404
      })
      this.realtime.disconnectSocketOnNote(note)
      throw err
    }
  }

  updateNoteAsync (note, drainRun) {
    return new Promise((resolve, reject) => {
      this.realtime.updateNote(note, (err, _note) => {
        if (err) {
          return reject(err)
        }
        return resolve(_note)
      }, drainRun)
    })
  }
}

exports.UpdateDirtyNoteJob = UpdateDirtyNoteJob
