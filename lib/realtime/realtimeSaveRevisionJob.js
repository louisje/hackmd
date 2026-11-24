'use strict'

const models = require('../models')
const logger = require('../logger')

/**
 * clean when user not in any rooms or user not in connected list
 */
class SaveRevisionJob {
  constructor (realtime) {
    this.realtime = realtime
    this.saverSleep = false
    this.inFlight = null
    this.persistenceErrors = 0
  }

  start () {
    if (this.timer) return
    this.timer = setInterval(this.saveRevision.bind(this), 5 * 60 * 1000)
  }

  stop () {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  saveRevision (options = {}) {
    if (!options.force && this.getSaverSleep()) return Promise.resolve()
    if (this.inFlight) return this.inFlight
    const task = new Promise((resolve, reject) => {
      try {
        models.Revision.saveAllNotesRevision((err, notes) => {
          if (err) {
            this.persistenceErrors++
            logger.error('revision saver failed: ' + err)
            return reject(err)
          }
          if (notes && notes.length <= 0) this.setSaverSleep(true)
          resolve(notes)
        }, { force: !!options.force, ...(options.drainRun ? { drainRun: options.drainRun } : {}) })
      } catch (err) {
        this.persistenceErrors++
        logger.error('revision saver failed: ' + err)
        reject(err)
      }
    })
    this.inFlight = task
    task.then(() => {
      if (this.inFlight === task) this.inFlight = null
    }, () => {
      if (this.inFlight === task) this.inFlight = null
    })
    // Timer callbacks do not await promises; keep their failures handled.
    task.catch(() => {})
    return task
  }

  async flushRevisions (drainRun) {
    await this.waitForInFlight()
    // Bypass the periodic saver sleep and revision age thresholds.
    await this.saveRevision({ force: true, drainRun })
    await this.waitForInFlight()
    if (this.getDrainStatus().persistenceErrors) throw new Error('revisions not safely flushed')
    return this.getDrainStatus()
  }

  async waitForInFlight () {
    while (this.inFlight) await Promise.allSettled([this.inFlight])
  }

  getDrainStatus () {
    return {
      activeRevisionWrites: this.inFlight ? 1 : 0,
      persistenceErrors: this.persistenceErrors
    }
  }

  getSaverSleep () {
    return this.saverSleep
  }

  setSaverSleep (val) {
    this.saverSleep = val
  }
}

exports.SaveRevisionJob = SaveRevisionJob
