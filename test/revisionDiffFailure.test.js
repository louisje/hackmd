/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { EventEmitter } = require('events')
const mock = require('mock-require')
const sinon = require('sinon')

describe('revision diff failure', () => {
  let worker
  beforeEach(() => {
    worker = new EventEmitter()
    worker.send = message => {
      process.nextTick(() => worker.emit('message', { msg: 'error', cacheKey: message.cacheKey, error: 'diff failed' }))
    }
    mock('child_process', { fork: () => worker })
    mock('../lib/config', { debug: false })
    mock('../lib/logger', { error: () => {} })
    delete require.cache[require.resolve('../lib/models/revision')]
  })

  afterEach(() => {
    mock.stopAll()
    delete require.cache[require.resolve('../lib/models/revision')]
    worker.emit('close', 0)
  })

  it('uses the parent transaction for a Note.afterCreate revision without opening a nested transaction', async () => {
    const Sequelize = require('sequelize')
    const tx = { LOCK: { UPDATE: 'UPDATE' } }
    const events = []
    const note = {
      id: 'n1',
      content: 'created',
      authorship: [],
      update: async (values, options) => {
        assert.strictEqual(options.transaction, tx)
        events.push('update-note')
      }
    }
    const Revision = {
      findAll: async options => {
        assert.strictEqual(options.transaction, tx)
        events.push('read-revisions')
        return []
      },
      create: async (values, options) => {
        assert.strictEqual(options.transaction, tx)
        events.push('create-revision')
        return { updatedAt: new Date() }
      }
    }
    const sequelize = {
      define: () => Revision,
      models: { Note: { findOne: async options => {
        assert.strictEqual(options.transaction, tx)
        return note
      } } },
      transaction: () => { throw new Error('unexpected nested transaction') }
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    await new Promise((resolve, reject) => Revision.saveNoteRevision(note, err => err ? reject(err) : resolve(), { transaction: tx }))
    assert.deepStrictEqual(events, ['read-revisions', 'create-revision', 'update-note'])
  })

  it('fails a pending revision save if the diff worker exits', async () => {
    worker.send = () => {}
    const Sequelize = require('sequelize')
    const latest = { content: 'before', lastContent: '' }
    const Revision = {
      findAll: async () => [latest],
      create: () => { throw new Error('must not create revision') }
    }
    const sequelize = {
      define: () => Revision,
      models: {
        Note: {
          findOne: async () => ({
            id: 'n1',
            content: 'after',
            update: () => { throw new Error('must not update savedAt') }
          })
        }
      },
      transaction: callback => {
        const transaction = { LOCK: { UPDATE: 'UPDATE' } }
        return callback(transaction)
      }
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    const pending = new Promise(resolve => Revision.saveNoteRevision({ id: 'n1' }, err => resolve(err)))
    await new Promise(resolve => setImmediate(resolve))
    worker.emit('close', 1)
    const error = await pending
    assert.match(String(error), /dmp worker exited/)
  })

  it('fails pending revision saves and retires the worker on IPC error', async () => {
    worker.send = () => {}
    let killed = false
    worker.kill = () => { killed = true }
    const Sequelize = require('sequelize')
    const Revision = {
      findAll: async () => [{ content: 'before', lastContent: '' }],
      create: () => { throw new Error('must not create revision') }
    }
    const sequelize = {
      define: () => Revision,
      models: {
        Note: {
          findOne: async () => ({ id: 'n1', content: 'after', update: () => { throw new Error('must not update savedAt') } })
        }
      },
      transaction: callback => {
        const transaction = { LOCK: { UPDATE: 'UPDATE' } }
        return callback(transaction)
      }
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    const pending = new Promise(resolve => Revision.saveNoteRevision({ id: 'n1' }, err => resolve(err)))
    await new Promise(resolve => setImmediate(resolve))
    const failure = new Error('IPC failed')
    worker.emit('error', failure)
    assert.strictEqual(await pending, failure)
    assert.strictEqual(killed, true)
  })

  it('times out an unresponsive worker and rejects every pending save', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      worker.send = () => {}
      let killed = 0
      worker.kill = () => { killed++ }
      const Sequelize = require('sequelize')
      const Revision = {
        findAll: async () => [{ content: 'before', lastContent: '' }],
        create: () => { throw new Error('must not create revision') }
      }
      const sequelize = {
        define: () => Revision,
        models: {
          Note: {
            findOne: async () => ({ id: 'n1', content: 'after', update: () => { throw new Error('must not update savedAt') } })
          }
        },
        transaction: callback => {
          const transaction = { LOCK: { UPDATE: 'UPDATE' } }
          return callback(transaction)
        }
      }
      require('../lib/models/revision')(sequelize, Sequelize)
      const save = () => new Promise(resolve => Revision.saveNoteRevision({ id: 'n1' }, err => resolve(err)))
      const first = save()
      const second = save()
      await new Promise(resolve => setImmediate(resolve))
      clock.tick(30000)
      const errors = await Promise.all([first, second])
      assert(errors.every(err => /dmp worker timed out/.test(String(err))))
      assert.strictEqual(killed, 1)
    } finally {
      clock.restore()
    }
  })

  it('uses an empty latest content rather than falling back to lastContent', async () => {
    const Sequelize = require('sequelize')
    let request
    worker.send = message => {
      request = message
      process.nextTick(() => worker.emit('message', {
        msg: 'check', cacheKey: message.cacheKey, result: 'patch'
      }))
    }
    const latest = { content: '', lastContent: 'stale', update: async () => {} }
    const Revision = {
      findAll: async () => [latest],
      create: async () => ({ updatedAt: new Date() })
    }
    const note = { id: 'n1', content: 'new', update: async () => {} }
    const sequelize = {
      define: () => Revision,
      models: { Note: { findOne: async () => note } },
      transaction: callback => {
        const transaction = { LOCK: { UPDATE: 'UPDATE' } }
        return callback(transaction)
      }
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    await new Promise((resolve, reject) => Revision.saveNoteRevision(note, err => err ? reject(err) : resolve()))
    assert.strictEqual(request.lastDoc, '')
    assert.strictEqual(request.currDoc, 'new')
  })

  it('checks an opt-in persistent fence before any revision database access', async () => {
    const Sequelize = require('sequelize')
    const transaction = { LOCK: { UPDATE: 'UPDATE' } }
    const calls = []
    const note = { id: 'n1', content: 'body', authorship: [], update: async () => { calls.push('savedAt') } }
    const Revision = {
      findAll: async () => { calls.push('find revisions'); return [] },
      create: async () => { calls.push('create revision'); return { updatedAt: new Date() } }
    }
    const sequelize = {
      define: () => Revision,
      models: { Note: { findOne: async () => { calls.push('find note'); return note } } },
      transaction: async operation => operation(transaction)
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    Revision.setWriterFence({ verifyTransaction: async tx => {
      assert.strictEqual(tx, transaction)
      calls.push('fence')
    } })
    const err = await new Promise(resolve => Revision.saveNoteRevision(note, error => resolve(error)))
    assert.strictEqual(err, null)
    assert.deepStrictEqual(calls, ['fence', 'find note', 'find revisions', 'create revision', 'savedAt'])
  })

  it('fails closed on revision fence rejection without touching Note or Revision', async () => {
    const Sequelize = require('sequelize')
    let accessed = false
    const Revision = { findAll: async () => { accessed = true } }
    const sequelize = {
      define: () => Revision,
      models: { Note: { findOne: async () => { accessed = true } } },
      transaction: async operation => operation({ LOCK: { UPDATE: 'UPDATE' } })
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    Revision.setWriterFence({ verifyTransaction: () => Promise.reject(new Error('fence closed')) })
    const error = await new Promise(resolve => Revision.saveNoteRevision({ id: 'n1' }, err => resolve(err)))
    assert.match(String(error), /fence closed/)
    assert.strictEqual(accessed, false)
  })

  it('locks the note and uses one transaction for revision and savedAt', async () => {
    const Sequelize = require('sequelize')
    const transaction = { LOCK: { UPDATE: 'UPDATE' } }
    const calls = []
    const note = {
      id: 'n1',
      content: 'first',
      authorship: [],
      update: async (values, options) => {
        assert.strictEqual(options.transaction, transaction)
        calls.push('savedAt')
        assert.deepStrictEqual(Object.keys(values), ['savedAt'])
      }
    }
    const Revision = {
      findAll: async options => {
        assert.strictEqual(options.transaction, transaction)
        calls.push('find revisions')
        return []
      },
      create: async (values, options) => {
        assert.strictEqual(options.transaction, transaction)
        calls.push('create revision')
        return { updatedAt: new Date() }
      }
    }
    const sequelize = {
      define: () => Revision,
      models: {
        Note: {
          findOne: async options => {
            assert.strictEqual(options.transaction, transaction)
            assert.strictEqual(options.lock, 'UPDATE')
            calls.push('lock note')
            return note
          }
        }
      },
      transaction: async callback => {
        calls.push('begin')
        const result = await callback(transaction)
        calls.push('commit')
        return result
      }
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    const err = await new Promise(resolve => Revision.saveNoteRevision(note, error => resolve(error)))
    assert.strictEqual(err, null)
    assert.deepStrictEqual(calls, ['begin', 'lock note', 'find revisions', 'create revision', 'savedAt', 'commit'])
  })

  it('serializes two saves for the same note using a row lock', async () => {
    const Sequelize = require('sequelize')
    let unlock
    let firstEntered = false
    const firstHolding = new Promise(resolve => { unlock = resolve })
    const events = []
    let queue = Promise.resolve()
    const Revision = {
      findAll: async () => [],
      create: async (values, options) => ({ updatedAt: new Date() })
    }
    const note = { id: 'n1', content: 'body', update: async () => {} }
    const sequelize = {
      define: () => Revision,
      models: {
        Note: {
          findOne: async options => {
            assert.strictEqual(options.lock, 'UPDATE')
            events.push('locked')
            if (!firstEntered) {
              firstEntered = true
              await firstHolding
            }
            return note
          }
        }
      },
      transaction: async callback => {
        const previous = queue
        let release
        queue = new Promise(resolve => { release = resolve })
        await previous
        try {
          const transaction = { LOCK: { UPDATE: 'UPDATE' } }
          return await callback(transaction)
        } finally {
          release()
        }
      }
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    const save = () => new Promise((resolve, reject) => Revision.saveNoteRevision(note, err => {
      if (err) reject(err)
      else resolve()
    }))
    const first = save()
    const second = save()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepStrictEqual(events, ['locked'])
    unlock()
    await Promise.all([first, second])
    assert.deepStrictEqual(events, ['locked', 'locked'])
  })

  it('rolls back revision creation if savedAt update fails', async () => {
    const Sequelize = require('sequelize')
    const transaction = { LOCK: { UPDATE: 'UPDATE' } }
    const failure = new Error('savedAt failed')
    let rolledBack = false
    let committed = false
    const Revision = {
      findAll: async () => [],
      create: async (values, options) => {
        assert.strictEqual(options.transaction, transaction)
        return { updatedAt: new Date() }
      }
    }
    const sequelize = {
      define: () => Revision,
      models: {
        Note: {
          findOne: async () => ({
            id: 'n1',
            content: 'text',
            update: async (values, options) => {
              assert.strictEqual(options.transaction, transaction)
              throw failure
            }
          })
        }
      },
      transaction: async callback => {
        try {
          const result = await callback(transaction)
          committed = true
          return result
        } catch (err) {
          rolledBack = true
          throw err
        }
      }
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    const result = await new Promise(resolve => Revision.saveNoteRevision({ id: 'n1' }, err => resolve(err)))
    assert.strictEqual(result, failure)
    assert.strictEqual(rolledBack, true)
    assert.strictEqual(committed, false)
  })

  it('does not advance savedAt when patch generation fails', async () => {
    const Sequelize = require('sequelize')
    const latest = { content: 'before', lastContent: '', update: () => { throw new Error('must not update revision') } }
    const Revision = {
      findAll: async () => [latest],
      create: () => { throw new Error('must not create revision') }
    }
    const lockedNote = { id: 'n1', content: 'after', update: () => { throw new Error('must not update savedAt') } }
    const transaction = { LOCK: { UPDATE: 'UPDATE' } }
    const sequelize = {
      define: () => Revision,
      models: { Note: { findOne: async () => lockedNote } },
      col: () => 'createdAt',
      transaction: callback => callback(transaction)
    }
    require('../lib/models/revision')(sequelize, Sequelize)
    const note = { id: 'n1', content: 'after', update: () => { throw new Error('must not update savedAt') } }
    const result = await new Promise(resolve => Revision.saveNoteRevision(note, (err, revision) => resolve({ err, revision })))
    assert(result.err instanceof Error)
    assert.strictEqual(result.err.message, 'diff failed')
    assert.strictEqual(result.revision, null)
  })
})
