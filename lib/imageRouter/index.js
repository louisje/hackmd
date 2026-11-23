'use strict'

const fs = require('fs')
const path = require('path')
const Router = require('express').Router
const formidable = require('formidable')

const readChunk = require('read-chunk')
const imageType = require('image-type')
const mime = require('mime-types')

const config = require('../config')
const logger = require('../logger')
const response = require('../response')
const { writeDrainGate } = require('../writeDrain')

const imageRouter = module.exports = Router()

function checkImageValid (filepath) {
  try {
    const buffer = readChunk.sync(filepath, 0, 12)
    /** @type {{ ext: string, mime: string } | null} */
    const mimetypeFromBuf = imageType(buffer)
    const mimeTypeFromExt = mime.lookup(path.extname(filepath))

    return mimetypeFromBuf && config.allowedUploadMimeTypes.includes(mimetypeFromBuf.mime) &&
          mimeTypeFromExt && config.allowedUploadMimeTypes.includes(mimeTypeFromExt)
  } catch (err) {
    logger.error(err)
    return false
  }
}

function cleanupTemporaryUploads (files) {
  if (!files || typeof files !== 'object') return
  for (const file of Object.values(files)) {
    for (const entry of [].concat(file || [])) {
      if (entry && typeof entry.filepath === 'string') {
        fs.unlink(entry.filepath, err => {
          if (err && err.code !== 'ENOENT') logger.error(err)
        })
      }
    }
  }
}

// upload image
imageRouter.post('/uploadimage', function (req, res) {
  var form = new formidable.IncomingForm({
    keepExtensions: true
  })

  form.parse(req, function (err, fields, files) {
    if (err || !files || !files.image || !files.image.filepath) {
      cleanupTemporaryUploads(files)
      return response.errorForbidden(req, res)
    } else {
      if (config.debug) {
        logger.info('SERVER received uploadimage: ' + JSON.stringify(files.image))
      }

      if (!checkImageValid(files.image.filepath)) {
        cleanupTemporaryUploads(files)
        return response.errorForbidden(req, res)
      }

      const uploadProvider = require('./' + config.imageUploadType)
      // Track provider completion independently of the HTTP connection.
      const admitted = writeDrainGate.admitDetached(() => new Promise((resolve, reject) => {
        let completed = false
        const watchdog = setTimeout(() => {
          // The remote write may still complete: retain the active counter.
          // Mark this drain unsafe rather than pretending cancellation worked.
          if (completed) return
          writeDrainGate.reportPersistenceError()
          logger.error(new Error('upload provider callback timed out'))
          if (!res.headersSent && !res.destroyed) res.status(504).end('upload timeout')
        }, 60000)
        const onComplete = (err, url) => {
          if (completed) return
          completed = true
          clearTimeout(watchdog)
          // Temporary files are outside the persistent upload snapshot.
          cleanupTemporaryUploads(files)
          if (err) logger.error(err)
          try {
            if (!res.headersSent && !res.destroyed) {
              if (err) res.status(500).end('upload image error')
              else res.send({ link: url })
            }
          } catch (responseError) {
            logger.error(responseError)
            // A failed HTTP response does not undo a completed provider write.
          }
          if (err) reject(err)
          else resolve()
        }
        try {
          uploadProvider.uploadImage(files.image.filepath, onComplete)
        } catch (err) {
          onComplete(err)
        }
      }))
      if (!admitted) {
        cleanupTemporaryUploads(files)
        res.set('Retry-After', '5')
        return res.status(503).end('Write drain in progress')
      }
    }
  })
})
