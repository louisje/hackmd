'use strict'
const fs = require('fs')
const { X509Certificate, createPrivateKey } = require('crypto')

function loadNotePeerConfig (env = process.env, read = fs.readFileSync) {
  if (env.CMD_NOTE_PEER_ROUTING !== 'true') return null
  if (env.CMD_DURABLE_WRITE_FENCE !== 'true') throw new Error('Note peer routing requires durable write fence')
  const port = Number(env.HACKMD_NOTE_PEER_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid Note peer port')
  const credentials = {}
  for (const name of ['key', 'cert', 'ca']) {
    const file = env['HACKMD_NOTE_PEER_' + name.toUpperCase() + '_FILE']
    if (!file) throw new Error('missing Note peer ' + name + ' file')
    credentials[name] = read(file)
  }
  const certificate = new X509Certificate(credentials.cert)
  if (!certificate.checkPrivateKey(createPrivateKey(credentials.key))) throw new Error('Note peer key mismatch')
  if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) throw new Error('Note peer certificate expired or not yet valid')
  return { credentials, fingerprint: certificate.fingerprint256, port, host: env.HACKMD_NOTE_PEER_HOST || '0.0.0.0', namespace: env.HACKMD_POD_NAMESPACE, servername: env.HACKMD_NOTE_PEER_SERVER_NAME || undefined }
}
exports.loadNotePeerConfig = loadNotePeerConfig
