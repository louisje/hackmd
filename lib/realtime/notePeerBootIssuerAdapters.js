'use strict'

const https = require('https')
const { isIP } = require('net')
const fs = require('fs').promises
const { tmpdir } = require('os')
const { join } = require('path')
const { randomBytes } = require('crypto')
const { execFile } = require('child_process')
const { promisify } = require('util')

const execute = promisify(execFile)
const serviceAccountDir = '/var/run/secrets/kubernetes.io/serviceaccount'

function createTokenReviewer ({ host, port = 443, directory = serviceAccountDir }) {
  if (!isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid Kubernetes API address')
  return async spec => {
    const [ca, token] = await Promise.all([fs.readFile(join(directory, 'ca.crt')), fs.readFile(join(directory, 'token'), 'utf8')])
    const body = JSON.stringify({ apiVersion: 'authentication.k8s.io/v1', kind: 'TokenReview', spec })
    return new Promise((resolve, reject) => {
      const request = https.request({
        hostname: host,
        port,
        ca,
        rejectUnauthorized: true,
        method: 'POST',
        path: '/apis/authentication.k8s.io/v1/tokenreviews',
        headers: { Authorization: 'Bearer ' + token.trim(), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }, response => {
        if (response.statusCode !== 201 && response.statusCode !== 200) {
          response.resume()
          reject(new Error('Kubernetes TokenReview HTTP ' + response.statusCode))
          return
        }
        let data = ''
        response.setEncoding('utf8')
        response.on('data', chunk => {
          data += chunk
          if (data.length > 65536) request.destroy(new Error('Kubernetes TokenReview response too large'))
        })
        response.on('error', reject)
        response.on('end', () => {
          try { resolve(JSON.parse(data).status) } catch (err) { reject(new Error('invalid Kubernetes TokenReview response')) }
        })
      })
      const timer = setTimeout(() => request.destroy(new Error('Kubernetes TokenReview timeout')), 3000)
      request.on('error', reject)
      request.on('close', () => clearTimeout(timer))
      request.end(body)
    })
  }
}

function createPeerLeafSigner ({ caCert, caKey }) {
  return async ({ publicKey, servername }) => {
    if (typeof servername !== 'string' || servername.length > 253 ||
        !servername.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
      throw new Error('invalid peer certificate DNS name')
    }
    const directory = await fs.mkdtemp(join(tmpdir(), 'note-peer-issuer-'))
    try {
      const keyFile = join(directory, 'public.pem')
      const extensions = join(directory, 'extensions.conf')
      await Promise.all([
        fs.writeFile(keyFile, publicKey, { mode: 0o600 }),
        fs.writeFile(extensions, [
          '[leaf]',
          'basicConstraints=critical,CA:FALSE',
          'keyUsage=critical,digitalSignature',
          'extendedKeyUsage=clientAuth,serverAuth',
          'subjectAltName=DNS:' + servername,
          ''
        ].join('\n'), { mode: 0o600 })
      ])
      const serial = '0x01' + randomBytes(19).toString('hex')
      const { stdout } = await execute('openssl', [
        'x509', '-new', '-force_pubkey', keyFile, '-subj', '/CN=' + servername,
        '-CA', caCert, '-CAkey', caKey, '-set_serial', serial,
        '-days', '7', '-extfile', extensions, '-extensions', 'leaf'
      ], { timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 16384 })
      return stdout
    } catch (err) {
      throw new Error('Note peer CA signing failed')
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  }
}

function createIssuanceHandler (issue) {
  return async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/note-peer/issue') {
      response.writeHead(404).end()
      return
    }
    try {
      const authorization = request.headers.authorization || ''
      if (!authorization.startsWith('Bearer ')) throw new Error('missing workload token')
      let body = ''
      request.setEncoding('utf8')
      for await (const chunk of request) {
        body += chunk
        if (body.length > 8192) throw new Error('issuance request too large')
      }
      const input = JSON.parse(body)
      const cert = await issue({
        token: authorization.slice(7),
        podUID: input.podUID,
        processBootID: input.processBootID,
        publicKey: input.publicKey
      })
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ cert }))
    } catch (err) {
      response.writeHead(403).end()
    }
  }
}

exports.createIssuanceHandler = createIssuanceHandler
exports.createTokenReviewer = createTokenReviewer
exports.createPeerLeafSigner = createPeerLeafSigner
