'use strict'
const fs = require('fs')
const { X509Certificate, createPrivateKey } = require('crypto')
const { execFile } = require('child_process')
const { isAbsolute } = require('path')
const { promisify } = require('util')

const runProvider = promisify(execFile)

function loadNotePeerConfig (env = process.env) {
  if (env.CMD_NOTE_PEER_ROUTING !== 'true') return null
  if (env.CMD_DURABLE_WRITE_FENCE !== 'true') throw new Error('Note peer routing requires durable write fence')
  const port = Number(env.HACKMD_NOTE_PEER_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid Note peer port')
  return { port, host: env.HACKMD_NOTE_PEER_HOST || '0.0.0.0', namespace: env.HACKMD_POD_NAMESPACE, servername: env.HACKMD_NOTE_PEER_SERVER_NAME || undefined }
}

async function loadNotePeerCredentials (identity, config, env = process.env, read = fs.promises.readFile, run = runProvider) {
  const readCredential = name => {
    const file = env['HACKMD_NOTE_PEER_' + name.toUpperCase() + '_FILE']
    if (!file) throw new Error('missing Note peer ' + name + ' file')
    return read(file)
  }
  const ca = await readCredential('ca')
  const provider = env.HACKMD_NOTE_PEER_PROVIDER
  let key, cert
  if (provider) {
    if (!isAbsolute(provider) || !config.namespace || !config.servername) throw new Error('Note peer provider requires an absolute executable path, namespace and server name')
    if (env.HACKMD_NOTE_PEER_KEY_FILE || env.HACKMD_NOTE_PEER_CERT_FILE) throw new Error('Note peer provider and static leaf files are mutually exclusive')
    try {
      const request = { ...identity, namespace: config.namespace, servername: config.servername }
      const { stdout } = await run(provider, [JSON.stringify(request)], { timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 65536 })
      const result = JSON.parse(stdout)
      if (typeof result.key !== 'string' || typeof result.cert !== 'string') throw new Error('invalid provider response')
      key = result.key
      cert = result.cert
    } catch (err) {
      // Provider output and subprocess errors can contain private material.
      throw new Error('Note peer credential provider failed')
    }
  } else {
    [key, cert] = await Promise.all([readCredential('key'), readCredential('cert')])
  }
  const certificate = new X509Certificate(cert)
  if (!certificate.checkPrivateKey(createPrivateKey(key))) throw new Error('Note peer key mismatch')
  if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) throw new Error('Note peer certificate expired or not yet valid')
  return { credentials: { key, cert, ca }, fingerprint: certificate.fingerprint256, expiresAt: Date.parse(certificate.validTo), automaticRotation: !!provider && env.HACKMD_NOTE_PEER_AUTO_ROTATE === 'true' }
}
exports.loadNotePeerConfig = loadNotePeerConfig
exports.loadNotePeerCredentials = loadNotePeerCredentials
