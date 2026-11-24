'use strict'

const https = require('https')
const { checkServerIdentity } = require('tls')
const { isIP } = require('net')
const { timingSafeEqual } = require('crypto')

const operations = ['drain', 'prepareResume', 'confirmReleasing', 'resume']
const limit = 65536

function readJson (stream) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    stream.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('RPC body too large'))
        stream.destroy()
      } else chunks.push(chunk)
    })
    stream.on('error', reject)
    stream.on('aborted', () => reject(new Error('RPC body aborted')))
    stream.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { reject(err) }
    })
  })
}

function equal (a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// Dedicated TLS listener, never mounted on the public HackMD router.
// The certificate fingerprint must identify the configured controller peer.
function createParticipantServer (endpoint, tls, authorizeCertificate) {
  if (!tls || !tls.key || !tls.cert || !tls.ca || typeof authorizeCertificate !== 'function') {
    throw new TypeError('mutual TLS and certificate authorization required')
  }
  return https.createServer({ ...tls, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    const send = (status, body) => {
      if (!res.destroyed) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
    }
    try {
      if (req.method !== 'POST' || req.url !== '/write-fence/v1') return send(404, {})
      if (!req.socket.authorized) return send(403, {})
      const certificate = req.socket.getPeerCertificate()
      const body = await readJson(req)
      if (!body || Object.keys(body).sort().join(',') !== 'lease,request,target' ||
          !body.target || !equal(body.target.podUID, endpoint.participant.podUID) ||
          !equal(body.target.processBootID, endpoint.participant.processBootID)) return send(409, {})
      if (!body.lease || Object.keys(body.lease).sort().join(',') !== 'owner,token' ||
          typeof body.lease.owner !== 'string' || !body.lease.owner ||
          !Number.isSafeInteger(body.lease.token) || body.lease.token <= 0 ||
          !await authorizeCertificate(certificate, body.lease.owner)) return send(403, {})
      const ack = await endpoint.handle(body.lease, body.request)
      send(200, ack)
    } catch (err) {
      send(409, { error: 'participant request rejected' })
    }
  })
}

// The resolver supplies a trusted HTTPS origin for an exact membership boot.
// Never follow redirects or accept an ACK from a different boot.
function createRemoteParticipant (identity, origin, tls, getLease, timeoutMs = 60000) {
  const url = new URL(origin)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !tls || !tls.key || !tls.cert || !tls.ca || typeof getLease !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 ||
      !identity || !identity.podUID || !identity.processBootID) throw new TypeError('invalid remote participant configuration')
  const serverName = tls.participantServerName
  if (serverName !== undefined && (typeof serverName !== 'string' || isIP(serverName) ||
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(serverName))) throw new Error('invalid participant TLS DNS identity')
  const target = { podUID: identity.podUID, processBootID: identity.processBootID }
  const runtime = {}
  for (const type of operations) {
    runtime[type] = async (generation, epoch) => {
      const lease = await getLease()
      if (!lease || typeof lease.owner !== 'string' || !lease.owner || !Number.isSafeInteger(lease.token) || lease.token <= 0) throw new Error('active lease required')
      const body = JSON.stringify({ target, lease: { owner: lease.owner, token: lease.token }, request: { type, generation, epoch } })
      if (Buffer.byteLength(body) > limit) throw new Error('RPC body too large')
      const ack = await new Promise((resolve, reject) => {
        const req = https.request(new URL('/write-fence/v1', url), {
          key: tls.key,
          cert: tls.cert,
          ca: tls.ca,
          rejectUnauthorized: true,
          ...(serverName ? { servername: serverName, checkServerIdentity: (_, certificate) => checkServerIdentity(serverName, certificate) } : {}),
          method: 'POST',
          agent: false,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
        }, res => {
          if (res.statusCode !== 200) {
            res.destroy()
            reject(new Error('participant RPC rejected: ' + res.statusCode))
          } else readJson(res).then(resolve, reject)
        })
        const timer = setTimeout(() => req.destroy(new Error('participant RPC timeout')), timeoutMs)
        req.on('close', () => clearTimeout(timer))
        req.on('error', reject)
        req.end(body)
      })
      if (!ack || ack.podUID !== target.podUID || ack.processBootID !== target.processBootID ||
          ack.generation !== generation || ack.epoch !== epoch) throw new Error('remote ACK identity mismatch')
      return ack
    }
  }
  return { ...target, runtime }
}

exports.createParticipantServer = createParticipantServer
exports.createRemoteParticipant = createRemoteParticipant
