'use strict'
const { loadNotePeerConfig, loadNotePeerCredentials } = require('./notePeerConfig')
const { NotePeerCertificates } = require('./notePeerCertificates')
const { NoteAuthority } = require('./noteAuthority')
const { WriteFencePostgresMembership } = require('../writeFencePostgresMembership')
const { inClusterPodInventory } = require('./noteKubernetesClient')
const { observeReadyPods } = require('./notePeerReadiness')
const { createNoteRouteResolver } = require('./noteRouting')
const { createNotePeerAdmission } = require('./notePeerAdmission')
const { createNotePeerListener } = require('./notePeerListener')
const { connectNotePeer } = require('./notePeerTransport')
const { installNoteIngressRouting } = require('./noteIngressRouting')

function createNotePeerRuntime ({ db, writer, server, engine, resolveNote, isStopping, onError, canRotate, onRotate, onDeadline, onRotationError }) {
  const config = loadNotePeerConfig()
  if (!config) return null
  const identity = writer.writer.identity
  const observedEpoch = () => writer.observedEpoch()
  const certificates = new NotePeerCertificates(db, identity)
  const authority = new NoteAuthority(db, identity)
  const membership = new WriteFencePostgresMembership(db)
  const listPods = inClusterPodInventory()
  const rotation = new (require('./notePeerRotation').NotePeerRotation)(db)
  const resolveRoute = createNoteRouteResolver({ authority, identity, listPods, namespace: config.namespace, port: config.port })
  const admit = createNotePeerAdmission({ identity, authority, membership, observedEpoch, resolveFingerprint: (peer, epoch) => certificates.resolve(peer, epoch) })
  let listener
  let bootCredentials
  let preflight
  let lifecycle
  let readyTimer
  let applicationListening = false
  const observe = signal => observeReadyPods(listPods, config.namespace, { signal })
  function assertReady (fresh) {
    if (!fresh() || closed || isStopping()) throw new Error('stale peer readiness observation')
  }
  async function checkReplacement () {
    if (closed || isStopping() || !applicationListening) return
    try {
      const { pods, fresh } = await observe()
      const own = pods.find(pod => pod.metadata.uid === identity.podUID)
      if (own && fresh() && !closed && !isStopping()) {
        const status = own.status.containerStatuses.find(c => c.name === 'codimd')
        await rotation.completeReadyReplacement(identity, Date.parse(status.state.running.startedAt), {
          deadline: Date.now() + 3000,
          containerID: status.containerID,
          assertReady: () => assertReady(fresh)
        })
      }
    } catch (err) { onRotationError(err) }
    if (!closed && !isStopping()) { readyTimer = setTimeout(checkReplacement, 30000); readyTimer.unref() }
  }
  const outgoing = new Set()
  let closed = false
  return {
    preflight () {
      if (!preflight) {
        preflight = (async () => {
          const supplied = await loadNotePeerCredentials(identity, config)
          await require('./notePeerCredentialPreflight').verifyNotePeerCredentials({ ...config, ...supplied })
          if (closed || isStopping()) throw new Error('peer runtime stopping')
          lifecycle = require('./notePeerCredentialLifecycle').createCredentialLifecycle({ expiresAt: supplied.expiresAt,
            enabled: supplied.automaticRotation,
            canRotate: async ({ signal, deadline }) => {
              if (!applicationListening || closed || isStopping() || !canRotate()) return false
              const { pods, fresh } = await observe(signal)
              if (!fresh() || signal.aborted || Date.now() >= deadline || closed || isStopping() || !canRotate()) return false
              const own = pods.find(pod => pod.metadata.uid === identity.podUID)
              if (!own) return false
              const { containerID } = own.status.containerStatuses.find(c => c.name === 'codimd')
              if (typeof containerID !== 'string' || !containerID) return false
              return rotation.reserve(identity, pods.map(pod => pod.metadata.uid), { signal, deadline, containerID, assertReady: () => assertReady(fresh) })
            },
            onRotate,
            onDeadline,
            onError: onRotationError })
          bootCredentials = supplied
          lifecycle.start()
          if (closed || isStopping()) throw new Error('peer runtime stopping')
          return supplied.fingerprint
        })()
      }
      return preflight
    },
    async start () {
      if (!bootCredentials || closed || isStopping()) throw new Error('peer runtime unavailable')
      if (await certificates.resolve(identity, observedEpoch()) !== bootCredentials.fingerprint) throw new Error('peer certificate startup binding mismatch')
      if (closed || isStopping()) throw new Error('peer runtime stopping')
      listener = createNotePeerListener({ ...config, ...bootCredentials, admit, engine, isStopping, onError })
      await listener.start()
      installNoteIngressRouting({ server,
        engine,
        resolveNote,
        resolveRoute,
        observedEpoch,
        connectPeer: async (route, noteId, epoch) => {
          if (closed || isStopping()) throw new Error('peer runtime stopping')
          const fingerprint = await certificates.resolve(route.owner, epoch)
          const socket = await connectNotePeer({ origin: route.origin, credentials: bootCredentials.credentials, fingerprint, servername: config.servername, request: { source: identity, target: route.owner, noteId, epoch, generation: route.owner.generation } })
          if (closed || isStopping()) { socket.destroy(); throw new Error('peer runtime stopping') }
          outgoing.add(socket)
          socket.once('close', () => outgoing.delete(socket))
          return socket
        } })
    },
    applicationReady () {
      if (closed || isStopping() || applicationListening) return
      applicationListening = true
      if (bootCredentials.automaticRotation) {
        checkReplacement()
      }
    },
    close () {
      closed = true
      if (readyTimer) clearTimeout(readyTimer)
      if (lifecycle) lifecycle.close()
      if (listener) listener.close()
      for (const socket of outgoing) socket.destroy()
    }
  }
}
exports.createNotePeerRuntime = createNotePeerRuntime
