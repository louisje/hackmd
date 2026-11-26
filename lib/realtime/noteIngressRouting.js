'use strict'

// Intercept only fresh WebSocket upgrades. Other HTTP traffic is untouched.
function installNoteIngressRouting ({ server, engine, socketPath = '/socket.io/', resolveNote, resolveRoute, connectPeer, observedEpoch }) {
  const listeners = server.listeners('upgrade')
  if (!listeners.length) throw new Error('Engine.IO upgrade listener missing')
  server.removeAllListeners('upgrade')
  const local = (req, socket, head) => { for (const listener of listeners) listener.call(server, req, socket, head) }
  server.on('upgrade', async (req, socket, head) => {
    let peer
    try {
      const url = new URL(req.url, 'http://internal.invalid')
      if (url.pathname !== socketPath || url.searchParams.get('transport') !== 'websocket' || url.searchParams.has('sid')) return local(req, socket, head)
      socket.on('error', () => socket.destroy())
      socket.pause()
      const timer = setTimeout(() => socket.destroy(), 5000)
      socket.once('close', () => clearTimeout(timer))
      const noteId = await resolveNote(req)
      if (!noteId) throw new Error('Note not found')
      const epoch = observedEpoch()
      const route = await resolveRoute(noteId, epoch)
      if (socket.destroyed) return
      if (route.kind !== 'remote') { clearTimeout(timer); engine.handleUpgrade(req, socket, head); socket.resume(); return }
      peer = await connectPeer(route, noteId, epoch)
      clearTimeout(timer)
      if (socket.destroyed) { peer.destroy(); return }
      socket.on('error', () => peer.destroy())
      socket.on('close', () => peer.destroy())
      peer.on('error', () => socket.destroy())
      peer.on('close', () => socket.destroy())
      // Preserve original signed cookie and WebSocket handshake bytes.
      const headers = req.rawHeaders
      let request = req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n'
      for (let i = 0; i < headers.length; i += 2) request += headers[i] + ': ' + headers[i + 1] + '\r\n'
      peer.write(request + '\r\n')
      if (head.length) peer.write(head)
      socket.pipe(peer).pipe(socket)
    } catch (_) { if (peer) peer.destroy(); socket.destroy() }
  })
}
exports.installNoteIngressRouting = installNoteIngressRouting
