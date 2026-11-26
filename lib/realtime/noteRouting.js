'use strict'

const { createKubernetesOriginResolver } = require('../writeFenceKubernetesDiscovery')

// Discovery is not authorization. The receiving peer must validate the exact
// boot, generation, epoch and original user session before admitting a socket.
function createNoteRouteResolver ({ authority, identity, listPods, namespace, port }) {
  if (!authority || typeof authority.resolveOwner !== 'function' || !identity || !identity.podUID || !identity.processBootID) throw new TypeError('Note routing identity required')
  const discover = createKubernetesOriginResolver({ listPods, namespace, port })
  return async (noteId, epoch) => {
    const owner = await authority.resolveOwner(noteId, epoch)
    if (!owner) return { kind: 'unclaimed' }
    if (owner.podUID === identity.podUID && owner.processBootID === identity.processBootID) return { kind: 'local', owner }
    const resolve = await discover([owner])
    const origin = resolve(owner)
    // Reject a route that changed during the asynchronous Kubernetes lookup.
    const current = await authority.resolveOwner(noteId, epoch)
    if (!current || current.podUID !== owner.podUID || current.processBootID !== owner.processBootID || current.generation !== owner.generation) throw new Error('Note route changed during discovery')
    return { kind: 'remote', owner, origin }
  }
}

exports.createNoteRouteResolver = createNoteRouteResolver
