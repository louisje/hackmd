'use strict'

const tls = require('tls')
const { once } = require('events')
const LIMIT = 16384

// Length-prefixed admission header; subsequent bytes belong to the tunnel.
async function readHeader (socket) {
  let data = Buffer.alloc(0)
  for (;;) {
    const chunk = socket.read()
    if (chunk === null) {
      await new Promise((resolve, reject) => {
        const cleanup = () => { socket.off('readable', ready); socket.off('close', closed); socket.off('error', failed) }
        const ready = () => { cleanup(); resolve() }
        const failed = err => { cleanup(); reject(err) }
        const closed = () => failed(new Error('peer closed'))
        socket.once('readable', ready); socket.once('close', closed); socket.once('error', failed)
        if (socket.destroyed || socket.readableEnded) closed()
      })
      continue
    }
    data = Buffer.concat([data, chunk])
    if (data.length < 4) continue
    const size = data.readUInt32BE(0)
    if (!size || size > LIMIT) throw new Error('invalid peer header size')
    if (data.length < size + 4) continue
    if (data.length > size + 4) socket.unshift(data.subarray(size + 4))
    return JSON.parse(data.subarray(4, size + 4).toString('utf8'))
  }
}
function writeHeader (socket, value) {
  const body = Buffer.from(JSON.stringify(value))
  if (!body.length || body.length > LIMIT) throw new Error('invalid peer header size')
  const length = Buffer.alloc(4); length.writeUInt32BE(body.length)
  socket.write(Buffer.concat([length, body]))
}
function createNotePeerServer ({ credentials, admit, onTunnel, timeoutMs = 5000 }) {
  if (!credentials || !credentials.key || !credentials.cert || !credentials.ca || typeof admit !== 'function' || typeof onTunnel !== 'function') throw new TypeError('peer TLS configuration required')
  return tls.createServer({ ...credentials, requestCert: true, rejectUnauthorized: true, handshakeTimeout: timeoutMs }, async socket => {
    socket.on('error', () => socket.destroy())
    const timer = setTimeout(() => socket.destroy(), timeoutMs)
    try {
      if (!socket.authorized) throw new Error('unauthorized peer')
      const request = await readHeader(socket)
      const context = await admit(socket.getPeerCertificate(), request)
      if (socket.destroyed) return
      writeHeader(socket, { accepted: true })
      clearTimeout(timer)
      await onTunnel(socket, context)
    } catch (_) { socket.destroy() } finally { clearTimeout(timer) }
  })
}
async function connectNotePeer ({ origin, credentials, request, fingerprint, servername, timeoutMs = 5000 }) {
  const url = new URL(origin)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !url.port || !credentials || !credentials.key || !credentials.cert || !credentials.ca || typeof fingerprint !== 'string' || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) throw new TypeError('invalid peer destination')
  const socket = tls.connect({ ...credentials, host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port), ...(servername ? { servername } : {}), rejectUnauthorized: true })
  socket.on('error', () => socket.destroy())
  const timer = setTimeout(() => socket.destroy(new Error('peer timeout')), timeoutMs)
  try {
    await Promise.race([once(socket, 'secureConnect'), once(socket, 'close').then(() => { throw new Error('peer closed before handshake') })])
    if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== fingerprint) throw new Error('peer certificate mismatch')
    writeHeader(socket, request)
    const response = await readHeader(socket)
    if (!response || response.accepted !== true) throw new Error('peer rejected')
    return socket
  } catch (err) { socket.destroy(); throw err } finally { clearTimeout(timer) }
}
exports.createNotePeerServer = createNotePeerServer
exports.connectNotePeer = connectNotePeer
