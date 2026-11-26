'use strict'

const http = require('http')
const { bindRemoteRequest } = require('./noteRemoteSocket')

// Dedicated parser, never exposed on a public listening socket. Only a fresh
// Engine.IO WebSocket handshake is permitted; no HTTP routes or polling SID.
function bridgeNoteUpgrade ({ engine, socket, context, socketPath = '/socket.io/', timeoutMs = 5000 }) {
  if (!engine || typeof engine.handleUpgrade !== 'function' || !socket || !context) throw new TypeError('invalid upgrade bridge')
  const parser = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
    res.writeHead(403, { Connection: 'close' }); res.end(); socket.destroy()
  })
  const timer = setTimeout(() => socket.destroy(), timeoutMs)
  socket.once('close', () => clearTimeout(timer))
  parser.on('clientError', () => socket.destroy())
  parser.once('upgrade', (req, connection, head) => {
    clearTimeout(timer)
    try {
      const url = new URL(req.url, 'http://internal.invalid')
      if (req.method !== 'GET' || !req.url.startsWith('/') || req.url.startsWith('//') || url.pathname !== socketPath || url.searchParams.get('transport') !== 'websocket' || url.searchParams.get('EIO') !== '4' || url.searchParams.has('sid')) throw new Error('invalid remote upgrade')
      bindRemoteRequest(req, context)
      engine.handleUpgrade(req, connection, head)
    } catch (_) { socket.destroy() }
  })
  parser.emit('connection', socket)
  socket.resume()
}
exports.bridgeNoteUpgrade = bridgeNoteUpgrade
