'use strict'

const fs = require('fs')
const { createAuthorizedParticipantServer } = require('./writeFenceTransportFactory')

function loadListenerConfig (env = process.env, read = fs.readFileSync) {
  if (env.CMD_WRITE_FENCE_TRANSPORT !== 'true') return null
  if (env.CMD_DURABLE_WRITE_FENCE !== 'true') throw new Error('transport requires durable write fence')
  const port = Number(env.HACKMD_WRITE_FENCE_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid write fence port')
  const files = ['KEY', 'CERT', 'CA', 'CONTROLLERS']
  for (const name of files) {
    if (!env['HACKMD_WRITE_FENCE_' + name + '_FILE']) throw new Error('missing write fence ' + name + ' file')
  }
  const get = name => read(env['HACKMD_WRITE_FENCE_' + name + '_FILE'])
  const bindings = JSON.parse(get('CONTROLLERS').toString())
  if (!Array.isArray(bindings) || !bindings.length || bindings.some(pair => !Array.isArray(pair) || pair.length !== 2)) throw new Error('invalid controller bindings')
  const controllerCertificates = new Map(bindings)
  if (controllerCertificates.size !== bindings.length) throw new Error('duplicate controller certificate')
  return { port, host: env.HACKMD_WRITE_FENCE_HOST || '0.0.0.0', tls: { key: get('KEY'), cert: get('CERT'), ca: get('CA') }, controllerCertificates }
}

function createListener ({ config, participant, leaseAdapter, isStopping, onError, reloadConfig, onReloadError }) {
  const server = createAuthorizedParticipantServer({ participant, leaseAdapter, ...config })
  let closed = false
  let started
  const reload = () => {
    if (closed || isStopping()) return
    try {
      const next = reloadConfig()
      if (!next || next.host !== config.host || next.port !== config.port) throw new Error('write fence listener address changed')
      server.rotateCredentials(next.tls, next.controllerCertificates)
    } catch (err) {
      onReloadError(err)
    }
  }
  return {
    start () {
      if (closed || isStopping()) return Promise.reject(new Error('listener stopping'))
      if (!started) {
        started = new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(config.port, config.host, () => {
            server.removeListener('error', reject)
            server.on('error', onError)
            if (closed || isStopping()) {
              server.close()
              reject(new Error('listener stopping'))
            } else {
              if (reloadConfig) process.on('SIGHUP', reload)
              resolve(server.address())
            }
          })
        })
      }
      return started
    },
    close () {
      closed = true
      process.removeListener('SIGHUP', reload)
      server.close()
      server.closeAllConnections()
    }
  }
}

exports.loadListenerConfig = loadListenerConfig
exports.createListener = createListener
