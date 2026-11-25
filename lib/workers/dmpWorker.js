'use strict'
// external modules
var DiffMatchPatch = require('@hackmd/diff-match-patch')
var dmp = new DiffMatchPatch()

// core
var config = require('../config')
var logger = require('../logger')

process.on('message', function (data) {
  if (!data || !data.msg || !data.cacheKey) {
    return logger.error('dmp worker error: not enough data')
  }
  switch (data.msg) {
    case 'create patch':
      if (!Object.hasOwnProperty.call(data, 'lastDoc') || !Object.hasOwnProperty.call(data, 'currDoc')) {
        return logger.error('dmp worker error: not enough data on create patch')
      }
      try {
        var patch = createPatch(data.lastDoc, data.currDoc)
        process.send({
          msg: 'check',
          result: patch,
          cacheKey: data.cacheKey
        })
      } catch (err) {
        logger.error('dmp worker error', err)
        process.send({
          msg: 'error',
          error: { message: err.message, stack: err.stack },
          cacheKey: data.cacheKey
        })
      }
      break
    case 'get revision':
      if (!Object.hasOwnProperty.call(data, 'revisions') || !Object.hasOwnProperty.call(data, 'count')) {
        return logger.error('dmp worker error: not enough data on get revision')
      }
      try {
        var result = getRevision(data.revisions, data.count)
        process.send({
          msg: 'check',
          result: result,
          cacheKey: data.cacheKey
        })
      } catch (err) {
        logger.error('dmp worker error', err)
        process.send({
          msg: 'error',
          error: { message: err.message, stack: err.stack },
          cacheKey: data.cacheKey
        })
      }
      break
  }
})

function createPatch (lastDoc, currDoc) {
  var msStart = (new Date()).getTime()
  var diff = dmp.diff_main(lastDoc, currDoc)
  var patch = dmp.patch_make(lastDoc, diff)
  patch = dmp.patch_toText(patch)
  var msEnd = (new Date()).getTime()
  if (config.debug) {
    logger.info(patch)
    logger.info((msEnd - msStart) + 'ms')
  }
  return patch
}

function getRevision (revisions, count) {
  var msStart = (new Date()).getTime()
  if (!Number.isInteger(count) || count < 1 || count > revisions.length) {
    throw new Error('invalid revision position')
  }
  // Replay each revision independently: patch coordinates are relative to
  // the preceding document, not to the initial document.
  const initial = revisions[revisions.length - 1]
  let content = initial.lastContent
  if (typeof content !== 'string') throw new Error('missing initial revision content')
  for (let i = revisions.length - 2; i >= count - 1; i--) {
    const revision = revisions[i]
    if (!revision.patch) throw new Error('missing revision patch')
    const [next, applied] = dmp.patch_apply(dmp.patch_fromText(revision.patch), content)
    if (!applied.every(Boolean) || next.length !== revision.length) {
      throw new Error('revision patch verification failed')
    }
    content = next
  }
  const target = revisions[count - 1]
  if (content.length !== target.length) throw new Error('revision length mismatch')
  var data = {
    content,
    patch: dmp.patch_fromText(target.patch || ''),
    authorship: target.authorship
  }
  var msEnd = (new Date()).getTime()
  if (config.debug) {
    logger.info((msEnd - msStart) + 'ms')
  }
  return data
}

// log uncaught exception
process.on('uncaughtException', function (err) {
  logger.error('An uncaught exception has occured.')
  logger.error(err)
  logger.error('Process will exit now.')
  process.exit(1)
})
