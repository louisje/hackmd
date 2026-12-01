'use strict'

const tls = require('tls')

// Exercise the actual Node/OpenSSL trust policy in both roles before any
// durable membership is registered. No credentials leave this process.
function verifyNotePeerCredentials ({ credentials, fingerprint, servername }, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const sockets = new Set()
    let server, client, timer
    let finished = false
    let serverVerified = false
    let clientVerified = false
    const finish = err => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (client) client.destroy()
      for (const socket of sockets) socket.destroy()
      if (server) server.close()
      if (err) reject(err)
      else resolve()
    }
    const check = () => {
      if (serverVerified && clientVerified) finish()
    }
    try {
      server = tls.createServer({ ...credentials, requestCert: true, rejectUnauthorized: true, handshakeTimeout: timeoutMs }, socket => {
        socket.on('error', finish)
        if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== fingerprint) return finish(new Error('peer credential client identity mismatch'))
        serverVerified = true
        check()
      })
      server.on('connection', socket => {
        sockets.add(socket)
        socket.on('error', finish)
        socket.once('close', () => sockets.delete(socket))
        if (finished) socket.destroy()
      })
      server.on('error', finish)
      server.on('tlsClientError', finish)
      timer = setTimeout(() => finish(new Error('peer credential preflight timeout')), timeoutMs)
      server.listen(0, '127.0.0.1', () => {
        if (finished) { server.close(); return }
        client = tls.connect({
          ...credentials,
          host: '127.0.0.1',
          port: server.address().port,
          rejectUnauthorized: true,
          ...(servername ? { servername } : {
            // No configured DNS identity: real peer connections still
            // validate their destination IP and pinned fingerprint.
            checkServerIdentity: () => undefined
          })
        })
        client.on('error', finish)
        client.once('secureConnect', () => {
          if (!client.authorized || client.getPeerCertificate().fingerprint256 !== fingerprint) return finish(new Error('peer credential server identity mismatch'))
          clientVerified = true
          check()
        })
      })
    } catch (err) { finish(err) }
  })
}

exports.verifyNotePeerCredentials = verifyNotePeerCredentials
