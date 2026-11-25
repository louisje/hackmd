'use strict'
// external modules
var Sequelize = require('sequelize')
var moment = require('moment')
var childProcess = require('child_process')
var shortId = require('shortid')
var path = require('path')
var util = require('util')

var Op = Sequelize.Op

// core
var config = require('../config')
var logger = require('../logger')

var dmpWorker = createDmpWorker()
var dmpCallbackCache = {}
const DMP_WORKER_TIMEOUT_MS = 30000

function finishDmpCallback (cacheKey, err, result) {
  const pending = dmpCallbackCache[cacheKey]
  if (!pending) return
  delete dmpCallbackCache[cacheKey]
  clearTimeout(pending.timer)
  pending.callback(err, result)
}

function failPendingDmpCallbacks (err) {
  Object.keys(dmpCallbackCache).forEach(key => finishDmpCallback(key, err, null))
}

function createDmpWorker () {
  var worker = childProcess.fork(path.resolve(__dirname, '../workers/dmpWorker.js'), {
    stdio: 'ignore'
  })
  if (config.debug) logger.info('dmp worker process started')
  worker.on('message', function (data) {
    if (!data || !data.msg || !data.cacheKey) {
      return logger.error('dmp worker error: not enough data on message')
    }
    var cacheKey = data.cacheKey
    switch (data.msg) {
      case 'error': {
        const error = new Error(data.error && data.error.message ? data.error.message : String(data.error))
        if (data.error && data.error.stack) error.stack = data.error.stack
        finishDmpCallback(cacheKey, error, null)
        break
      }
      case 'check':
        finishDmpCallback(cacheKey, null, data.result)
        break
    }
  })
  worker.on('error', function (err) {
    if (dmpWorker === worker) {
      dmpWorker = null
      failPendingDmpCallbacks(err)
      worker.kill()
    }
  })
  worker.on('close', function (code) {
    if (dmpWorker === worker) {
      dmpWorker = null
      failPendingDmpCallbacks(new Error('dmp worker exited with code ' + code))
    }
    if (config.debug) logger.info('dmp worker process exited with code ' + code)
  })
  return worker
}

function sendDmpWorker (data, callback) {
  if (!dmpWorker) dmpWorker = createDmpWorker()
  var cacheKey = Date.now() + '_' + shortId.generate()
  const requestWorker = dmpWorker
  const timer = setTimeout(() => {
    // All requests on this worker are unsafe after a timeout.
    if (dmpWorker === requestWorker) {
      dmpWorker = null
      failPendingDmpCallbacks(new Error('dmp worker timed out'))
      requestWorker.kill()
    }
  }, DMP_WORKER_TIMEOUT_MS)
  dmpCallbackCache[cacheKey] = { callback, timer }
  data = Object.assign(data, { cacheKey })
  try {
    requestWorker.send(data, err => {
      if (err) finishDmpCallback(cacheKey, err, null)
    })
  } catch (err) {
    finishDmpCallback(cacheKey, err, null)
  }
}

module.exports = function (sequelize, DataTypes) {
  var Revision = sequelize.define('Revision', {
    id: {
      type: DataTypes.UUID,
      primaryKey: true,
      defaultValue: Sequelize.UUIDV4
    },
    patch: {
      type: DataTypes.TEXT('long'),
      get: function () {
        return sequelize.processData(this.getDataValue('patch'), '')
      },
      set: function (value) {
        this.setDataValue('patch', sequelize.stripNullByte(value))
      }
    },
    lastContent: {
      type: DataTypes.TEXT('long'),
      get: function () {
        return sequelize.processData(this.getDataValue('lastContent'), '')
      },
      set: function (value) {
        this.setDataValue('lastContent', sequelize.stripNullByte(value))
      }
    },
    content: {
      type: DataTypes.TEXT('long'),
      get: function () {
        return sequelize.processData(this.getDataValue('content'), '')
      },
      set: function (value) {
        this.setDataValue('content', value == null ? value : sequelize.stripNullByte(value))
      }
    },
    length: {
      type: DataTypes.INTEGER
    },
    authorship: {
      type: DataTypes.TEXT('long'),
      get: function () {
        return sequelize.processData(this.getDataValue('authorship'), [], JSON.parse)
      },
      set: function (value) {
        this.setDataValue('authorship', value ? JSON.stringify(value) : value)
      }
    }
  })

  Revision.associate = function (models) {
    Revision.belongsTo(models.Note, {
      foreignKey: 'noteId',
      as: 'note',
      constraints: false,
      onDelete: 'CASCADE',
      hooks: true
    })
  }
  Revision.getNoteRevisions = function (note, callback) {
    Revision.findAll({
      where: {
        noteId: note.id
      },
      order: [['createdAt', 'DESC']]
    }).then(function (revisions) {
      var data = []
      for (var i = 0, l = revisions.length; i < l; i++) {
        var revision = revisions[i]
        data.push({
          time: moment(revision.createdAt).valueOf(),
          length: revision.length
        })
      }
      callback(null, data)
    }).catch(function (err) {
      callback(err, null)
    })
  }
  Revision.getPatchedNoteRevisionByTime = function (note, time, callback) {
    // find all revisions to prepare for all possible calculation
    Revision.findAll({
      where: {
        noteId: note.id
      },
      order: [['createdAt', 'DESC']]
    }).then(function (revisions) {
      if (revisions.length <= 0) return callback(null, null)
      // Derive the position from the same database snapshot as the chain.
      // A separate count can observe a concurrent revision insert.
      const count = revisions.filter(revision => moment(revision.createdAt).valueOf() >= moment(time).valueOf()).length
      if (count <= 0) return callback(null, null)
      sendDmpWorker({
        msg: 'get revision',
        revisions: revisions,
        count: count
      }, callback)
    }).catch(function (err) {
      return callback(err, null)
    })
  }
  Revision.checkAllNotesRevision = function (callback) {
    Revision.saveAllNotesRevision(function (err, notes) {
      if (err) return callback(err, null)
      if (!notes || notes.length <= 0) {
        return callback(null, notes)
      } else {
        Revision.checkAllNotesRevision(callback)
      }
    })
  }
  Revision.saveAllNotesRevision = function (callback, options = {}) {
    sequelize.models.Note.findAll({
      // query all notes that need to save for revision
      where: {
        [Op.and]: [
          {
            lastchangeAt: {
              [Op.or]: {
                [Op.eq]: null,
                [Op.and]: {
                  [Op.ne]: null,
                  [Op.gt]: sequelize.col('createdAt')
                }
              }
            }
          },
          {
            savedAt: {
              [Op.or]: {
                [Op.eq]: null,
                [Op.lt]: sequelize.col('lastchangeAt')
              }
            }
          }
        ]
      }
    }).then(function (notes) {
      if (notes.length <= 0) return callback(null, notes)
      var savedNotes = []
      Promise.allSettled(notes.map(note => new Promise((resolve, reject) => {
        const _callback = (err, result) => err ? reject(err) : resolve(result)
        // revision saving policy: note not been modified for 5 mins or not save for 10 mins
        if (!options.force && note.lastchangeAt && note.savedAt) {
          var lastchangeAt = moment(note.lastchangeAt)
          var savedAt = moment(note.savedAt)
          if (moment().isAfter(lastchangeAt.add(5, 'minutes'))) {
            savedNotes.push(note)
            Revision.saveNoteRevision(note, _callback)
          } else if (lastchangeAt.isAfter(savedAt.add(10, 'minutes'))) {
            savedNotes.push(note)
            Revision.saveNoteRevision(note, _callback)
          } else {
            return _callback(null, null)
          }
        } else {
          savedNotes.push(note)
          Revision.saveNoteRevision(note, _callback, { drainRun: options.drainRun })
        }
      }))).then(results => {
        const failed = results.find(result => result.status === 'rejected')
        if (failed) return callback(failed.reason, null)
        // return null when no notes need saving at this moment but have delayed tasks to be done
        var result = ((savedNotes.length === 0) && (notes.length > savedNotes.length)) ? null : savedNotes
        return callback(null, result)
      })
    }).catch(function (err) {
      return callback(err, null)
    })
  }
  // Hold a per-note row lock across revision-chain changes and savedAt.
  // Diff generation is awaited while locked to prevent concurrent revisions
  // from using the same previous version.
  // Opt-in only: caller must coordinate deployment-wide writer fencing.
  let writerFence = null
  Revision.setWriterFence = function (runtime) {
    if (runtime !== null && (!runtime || typeof runtime.verifyTransaction !== 'function')) {
      throw new TypeError('writer fence runtime required')
    }
    writerFence = runtime
  }
  Revision.saveNoteRevision = function (note, callback, options = {}) {
    // A Note.afterCreate hook must use its parent's transaction: a separate
    // transaction cannot see the uncommitted Note and can deadlock on it.
    const save = async (transaction, drainAuthorized = false) => {
      if (writerFence && !drainAuthorized) await writerFence.verifyTransaction(transaction)
      const lockedNote = await sequelize.models.Note.findOne({
        where: { id: note.id },
        transaction,
        lock: transaction.LOCK.UPDATE
      })
      if (!lockedNote) throw new Error('note disappeared during revision save')
      const revisions = await Revision.findAll({
        where: { noteId: note.id },
        order: [['createdAt', 'DESC']],
        transaction
      })
      let revision
      if (revisions.length === 0) {
        revision = await Revision.create({
          noteId: lockedNote.id,
          lastContent: lockedNote.content || '',
          length: (lockedNote.content || '').length,
          authorship: lockedNote.authorship
        }, { transaction })
      } else {
        const latest = revisions[0]
        const patch = await new Promise((resolve, reject) => {
          // The content getter maps SQL NULL to '', so inspect the raw value
          // to distinguish an initial revision from a genuinely empty note.
          const rawContent = typeof latest.getDataValue === 'function' ? latest.getDataValue('content') : latest.content
          sendDmpWorker({ msg: 'create patch', lastDoc: rawContent == null ? latest.lastContent : latest.content, currDoc: lockedNote.content }, (err, result) => {
            if (err) reject(err)
            else resolve(result)
          })
        })
        if (!patch) {
          latest.changed('updatedAt', true)
          revision = await latest.update({ updatedAt: Date.now() }, { transaction })
        } else {
          revision = await Revision.create({
            noteId: lockedNote.id,
            // The Note lock serializes allocation of millisecond timestamps.
            // Keep the public time-based revision identifier strictly ordered.
            createdAt: new Date(Math.max(Date.now(), new Date(latest.createdAt).getTime() + 1 || 0)),
            patch,
            content: lockedNote.content,
            length: lockedNote.content.length,
            authorship: lockedNote.authorship
          }, { transaction })
          await latest.update({ content: null }, { transaction })
        }
      }
      await lockedNote.update({ savedAt: revision.updatedAt }, { transaction })
      return revision
    }
    const operation = options.drainRun
      ? Promise.resolve().then(() => options.drainRun(transaction => save(transaction, true)))
      : options.transaction
        ? Promise.resolve().then(() => save(options.transaction))
        : sequelize.transaction(save)
    operation.then(revision => callback(null, revision)).catch(err => callback(err, null))
  }
  Revision.saveNoteRevisionAsync = util.promisify(Revision.saveNoteRevision)
  return Revision
}
