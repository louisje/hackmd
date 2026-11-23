/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const mock = require('mock-require')
const sinon = require('sinon')
const { removeModuleFromRequireCache, removeLibModuleCache } = require('./utils')

describe('save revision job', function () {
  let clock
  let mockModels
  let realtime
  beforeEach(() => {
    removeLibModuleCache()
    mockModels = {
      Revision: {
        saveAllNotesRevision: sinon.stub()
      }
    }
    clock = sinon.useFakeTimers()
    mock('../../lib/processQueue', require('../testDoubles/ProcessQueueFake'))
    mock('../../lib/logger', {
      error: () => {},
      info: () => {}
    })
    mock('../../lib/history', {})
    mock('../../lib/models', mockModels)
    mock('../../lib/config', {
      debug: true
    })
    mock('../../lib/realtimeUpdateDirtyNoteJob', require('../testDoubles/realtimeJobStub'))
    mock('../../lib/realtimeCleanDanglingUserJob', require('../testDoubles/realtimeJobStub'))
  })

  afterEach(() => {
    clock.restore()
    removeModuleFromRequireCache('../../lib/realtime/realtime')
    removeModuleFromRequireCache('../../lib/realtime/realtimeSaveRevisionJob')
    mock.stopAll()
    sinon.restore()
  })

  it('tracks pending revision callbacks and prevents overlapping saves', async () => {
    let finish
    mockModels.Revision.saveAllNotesRevision.callsFake(cb => { finish = cb })
    const { SaveRevisionJob } = require('../../lib/realtime/realtimeSaveRevisionJob')
    const job = new SaveRevisionJob({})
    const first = job.saveRevision()
    const second = job.saveRevision()
    assert.strictEqual(first, second)
    assert.strictEqual(mockModels.Revision.saveAllNotesRevision.callCount, 1)
    assert.strictEqual(job.getDrainStatus().activeRevisionWrites, 1)
    let completed = false
    const waiting = job.waitForInFlight().then(() => { completed = true })
    await Promise.resolve()
    assert.strictEqual(completed, false)
    finish(null, [1])
    await first
    await waiting
    assert.strictEqual(job.getDrainStatus().activeRevisionWrites, 0)
  })

  it('records persistence failure without claiming a successful drain', async () => {
    mockModels.Revision.saveAllNotesRevision.callsFake(cb => cb(new Error('db unavailable')))
    const { SaveRevisionJob } = require('../../lib/realtime/realtimeSaveRevisionJob')
    const job = new SaveRevisionJob({})
    await assert.rejects(job.saveRevision(), /db unavailable/)
    await job.waitForInFlight()
    assert.deepStrictEqual(job.getDrainStatus(), { activeRevisionWrites: 0, persistenceErrors: 1 })
  })

  it('forces revision flush despite saver sleep and propagates force flag', async () => {
    mockModels.Revision.saveAllNotesRevision.callsFake((cb, options) => cb(null, []))
    const { SaveRevisionJob } = require('../../lib/realtime/realtimeSaveRevisionJob')
    const job = new SaveRevisionJob({})
    job.setSaverSleep(true)
    await job.flushRevisions()
    assert.strictEqual(mockModels.Revision.saveAllNotesRevision.callCount, 1)
    assert.deepStrictEqual(mockModels.Revision.saveAllNotesRevision.firstCall.args[1], { force: true })
  })

  it('rejects forced revision flush on persistence error', async () => {
    mockModels.Revision.saveAllNotesRevision.callsFake(cb => cb(new Error('db failed')))
    const { SaveRevisionJob } = require('../../lib/realtime/realtimeSaveRevisionJob')
    const job = new SaveRevisionJob({})
    await assert.rejects(job.flushRevisions(), /db failed/)
    assert.strictEqual(job.getDrainStatus().persistenceErrors, 1)
  })

  it('should execute save revision job every 5 min', (done) => {
    mockModels.Revision.saveAllNotesRevision.callsFake((callback) => {
      callback(null, [])
    })
    realtime = require('../../lib/realtime/realtime')
    clock.tick(5 * 60 * 1000)
    clock.restore()
    setTimeout(() => {
      assert(mockModels.Revision.saveAllNotesRevision.called)
      assert(realtime.saveRevisionJob.getSaverSleep() === true)
      done()
    }, 50)
  })

  it('should not set saverSleep when more than 1 note save revision', (done) => {
    mockModels.Revision.saveAllNotesRevision.callsFake((callback) => {
      callback(null, [1])
    })
    realtime = require('../../lib/realtime/realtime')
    clock.tick(5 * 60 * 1000)
    clock.restore()
    setTimeout(() => {
      assert(mockModels.Revision.saveAllNotesRevision.called)
      assert(realtime.saveRevisionJob.getSaverSleep() === false)
      done()
    }, 50)
  })
})
