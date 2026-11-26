'use strict'
const { loadNotePeerConfig } = require('./notePeerConfig')
const { NotePeerCertificates } = require('./notePeerCertificates')
const { NoteAuthority } = require('./noteAuthority')
const { WriteFencePostgresMembership } = require('../writeFencePostgresMembership')
const { inClusterPodInventory } = require('./noteKubernetesClient')
const { createNoteRouteResolver } = require('./noteRouting')
const { createNotePeerAdmission } = require('./notePeerAdmission')
const { createNotePeerListener } = require('./notePeerListener')
const { connectNotePeer } = require('./notePeerTransport')
const { installNoteIngressRouting } = require('./noteIngressRouting')

function createNotePeerRuntime ({ db, writer, server, engine, resolveNote, isStopping, onError }) {
  const config = loadNotePeerConfig()
  if (!config) return null
  const identity = writer.writer.identity
  const observedEpoch = () => writer.observedEpoch()
  const certificates = new NotePeerCertificates(db, identity)
  const authority = new NoteAuthority(db, identity)
  const membership = new WriteFencePostgresMembership(db)
  const resolveRoute = createNoteRouteResolver({ authority, identity, listPods: inClusterPodInventory(), namespace: config.namespace, port: config.port })
  const admit = createNotePeerAdmission({ identity, authority, membership, observedEpoch, resolveFingerprint: (peer, epoch) => certificates.resolve(peer, epoch) })
  const listener = createNotePeerListener({ ...config, admit, engine, isStopping, onError })
  const outgoing = new Set()
  let closed = false
  return {
    async start () {
      await certificates.register(config.fingerprint, observedEpoch())
      await listener.start()
      installNoteIngressRouting({ server,
        engine,
        resolveNote,
        resolveRoute,
        observedEpoch,
        connectPeer: async (route, noteId, epoch) => {
          if (closed || isStopping()) throw new Error('peer runtime stopping')
          const fingerprint = await certificates.resolve(route.owner, epoch)
          const socket = await connectNotePeer({ origin: route.origin, credentials: config.credentials, fingerprint, servername: config.servername, request: { source: identity, target: route.owner, noteId, epoch, generation: route.owner.generation } })
          if (closed || isStopping()) { socket.destroy(); throw new Error('peer runtime stopping') }
          outgoing.add(socket)
          socket.once('close', () => outgoing.delete(socket))
          return socket
        } })
    },
    close () {
      closed = true
      listener.close()
      for (const socket of outgoing) socket.destroy()
    }
  }
}
exports.createNotePeerRuntime = createNotePeerRuntime
