'use strict'
// history
// external modules
var LZString = require('@hackmd/lz-string')

// core
var config = require('../config')
var logger = require('../logger')
var response = require('../response')
var models = require('../models')

// Opt-in only: production must enable fencing for ALL writers together.
let writerFence = null
function setWriterFence (runtime) {
  if (runtime !== null && (!runtime || typeof runtime.verifyTransaction !== 'function')) {
    throw new TypeError('writer fence runtime required')
  }
  writerFence = runtime
}

async function historyTransaction (operation) {
  return models.sequelize.transaction(async transaction => {
    if (writerFence) await writerFence.verifyTransaction(transaction)
    return operation(transaction)
  })
}

function getHistory (userid, callback) {
  models.User.findOne({
    where: {
      id: userid
    }
  }).then(function (user) {
    if (!user) {
      return callback(null, null)
    }
    var history = parseStoredHistory(user)
    if (config.debug) {
      logger.info('read history success: ' + user.id)
    }
    return callback(null, history)
  }).catch(function (err) {
    logger.error('read history failed: ' + err)
    return callback(err, null)
  })
}

function parseStoredHistory (user) {
  var history = {}
  if (user.history) {
    history = JSON.parse(user.history)
    // migrate LZString encoded note id to base64url encoded note id
    for (let i = 0, l = history.length; i < l; i++) {
      // Calculate minimal string length for an UUID that is encoded
      // base64 encoded and optimize comparsion by using -1
      // this should make a lot of LZ-String parsing errors obsolete
      // as we can assume that a nodeId that is 48 chars or longer is a
      // noteID.
      const base64UuidLength = ((4 * 36) / 3) - 1
      if (!(history[i].id.length > base64UuidLength)) {
        continue
      }
      try {
        const id = LZString.decompressFromBase64(history[i].id)
        if (id && models.Note.checkNoteIdValid(id)) {
          history[i].id = models.Note.encodeNoteId(id)
        }
      } catch (err) {
        // most error here comes from LZString, ignore
        if (err.message === 'Cannot read property \'charAt\' of undefined') {
          logger.warning('Looks like we can not decode "' + history[i].id + '" with LZString. Can be ignored.')
        } else {
          logger.error(err)
        }
      }
    }
    history = parseHistoryToObject(history)
  }
  return history
}

function setHistory (userid, history, callback) {
  // Full replacement is intentional, but must serialize with incremental edits.
  historyTransaction(async transaction => {
    const user = await models.User.findOne({
      where: { id: userid }, transaction, lock: transaction.LOCK.UPDATE
    })
    if (!user) return [0]
    await user.update({ history: JSON.stringify(parseHistoryToArray(history)) }, { transaction })
    return [1]
  }).then(count => callback(null, count)).catch(err => {
    logger.error('set history failed: ' + err)
    callback(err, null)
  })
}

// Every read-modify-write must hold the same User row lock until commit.
async function mutateHistory (userid, mutation, drainRun) {
  return (drainRun || historyTransaction)(async transaction => {
    const user = await models.User.findOne({
      where: { id: userid }, transaction, lock: transaction.LOCK.UPDATE
    })
    if (!user) return null
    const history = parseStoredHistory(user)
    const changed = mutation(history)
    if (changed === false) return false
    await user.update({ history: JSON.stringify(parseHistoryToArray(history)) }, { transaction })
    return true
  })
}

function updateHistory (userid, noteId, document, time, drainRun) {
  if (!userid || !noteId || typeof document === 'undefined') return Promise.resolve()
  return mutateHistory(userid, history => {
    if (!history[noteId]) history[noteId] = {}
    const noteHistory = history[noteId]
    const noteInfo = models.Note.parseNoteInfo(document)
    noteHistory.id = noteId
    noteHistory.text = noteInfo.title
    noteHistory.time = time || Date.now()
    noteHistory.tags = noteInfo.tags
  }, drainRun)
}

function parseHistoryToArray (history) {
  var _history = []
  Object.keys(history).forEach(function (key) {
    var item = history[key]
    _history.push(item)
  })
  return _history
}

function parseHistoryToObject (history) {
  var _history = {}
  for (var i = 0, l = history.length; i < l; i++) {
    var item = history[i]
    _history[item.id] = item
  }
  return _history
}

function historyGet (req, res) {
  if (req.isAuthenticated()) {
    getHistory(req.user.id, function (err, history) {
      if (err) return response.errorInternalError(req, res)
      if (!history) return response.errorNotFound(req, res)
      res.send({
        history: parseHistoryToArray(history)
      })
    })
  } else {
    return response.errorForbidden(req, res)
  }
}

function historyPost (req, res) {
  if (req.isAuthenticated()) {
    var noteId = req.params.noteId
    if (!noteId) {
      if (typeof req.body.history === 'undefined') return response.errorBadRequest(req, res)
      if (config.debug) { logger.info('SERVER received history from [' + req.user.id + ']: ' + req.body.history) }
      try {
        var history = JSON.parse(req.body.history)
      } catch (err) {
        return response.errorBadRequest(req, res)
      }
      if (Array.isArray(history)) {
        setHistory(req.user.id, history, function (err, count) {
          if (err) return response.errorInternalError(req, res)
          res.end()
        })
      } else {
        return response.errorBadRequest(req, res)
      }
    } else {
      if (typeof req.body.pinned === 'undefined') return response.errorBadRequest(req, res)
      if (req.body.pinned !== 'true' && req.body.pinned !== 'false') return response.errorBadRequest(req, res)
      mutateHistory(req.user.id, history => {
        if (!history[noteId]) return false
        history[noteId].pinned = (req.body.pinned === 'true')
      }).then(changed => {
        if (!changed) return response.errorNotFound(req, res)
        res.end()
      }).catch(() => response.errorInternalError(req, res))
    }
  } else {
    return response.errorForbidden(req, res)
  }
}

function historyDelete (req, res) {
  if (req.isAuthenticated()) {
    var noteId = req.params.noteId
    if (!noteId) {
      setHistory(req.user.id, [], function (err, count) {
        if (err) return response.errorInternalError(req, res)
        res.end()
      })
    } else {
      mutateHistory(req.user.id, history => {
        delete history[noteId]
      }).then(changed => {
        if (changed === null) return response.errorNotFound(req, res)
        res.end()
      }).catch(() => response.errorInternalError(req, res))
    }
  } else {
    return response.errorForbidden(req, res)
  }
}

// public
exports.historyGet = historyGet
exports.historyPost = historyPost
exports.historyDelete = historyDelete
exports.updateHistory = updateHistory
exports.setWriterFence = setWriterFence
