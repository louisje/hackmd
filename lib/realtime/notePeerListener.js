'use strict'
const { createNotePeerServer } = require('./notePeerTransport')
const { bridgeNoteUpgrade } = require('./noteUpgradeBridge')

function createNotePeerListener ({ credentials, admit, engine, port, host = '0.0.0.0', onError, isStopping = () => false }) {
  const sockets = new Set()
  let closed = false
  let started
  const server = createNotePeerServer({ credentials,
    admit: async (cert, request) => {
      if (closed || isStopping()) throw new Error('peer listener stopping')
      const context = await admit(cert, request)
      if (closed || isStopping()) throw new Error('peer listener stopping')
      return context
    },
    onTunnel: (socket, context) => {
      if (closed || isStopping()) return socket.destroy()
      bridgeNoteUpgrade({ engine, socket, context })
    } })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    if (closed) socket.destroy()
  })
  return {
    start () {
      if (closed || isStopping()) return Promise.reject(new Error('peer listener stopping'))
      if (!started) {
        started = new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, host, () => {
            server.removeListener('error', reject)
            server.on('error', onError || (() => {}))
            if (closed || isStopping()) { server.close(); reject(new Error('peer listener stopping')) } else resolve(server.address())
          })
        })
      }
      return started
    },
    close () {
      closed = true
      server.close()
      for (const socket of sockets) socket.destroy()
    }
  }
}
exports.createNotePeerListener = createNotePeerListener
