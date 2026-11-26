'use strict'

// Peer certificates are bound to exact process identities by trusted deployment
// configuration. CA trust alone is not sufficient to authorize a peer.
function createNotePeerAdmission ({ identity, certificates, resolveFingerprint, authority, membership, observedEpoch }) {
  if (!identity || !identity.podUID || !identity.processBootID || (typeof resolveFingerprint !== 'function' && (!(certificates instanceof Map) || !certificates.size)) || !authority || typeof authority.resolveOwner !== 'function' || !membership || typeof membership.list !== 'function' || typeof observedEpoch !== 'function') throw new TypeError('invalid peer admission configuration')
  const bindings = new Map()
  for (const [fingerprint, peer] of (certificates || [])) {
    if (!/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint) || !peer || !peer.podUID || !peer.processBootID) throw new TypeError('invalid peer certificate binding')
    bindings.set(fingerprint, { podUID: peer.podUID, processBootID: peer.processBootID })
  }
  const same = (a, b) => !!a && !!b && a.podUID === b.podUID && a.processBootID === b.processBootID
  return async (certificate, request) => {
    if (!request || !request.source || !certificate || !same(identity, request.target)) throw new Error('peer identity mismatch')
    if (typeof request.noteId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.noteId) || typeof request.generation !== 'string' || !/^[1-9][0-9]*$/.test(request.generation) || !Number.isSafeInteger(request.epoch) || request.epoch !== observedEpoch()) throw new Error('peer route invalid')
    const bound = resolveFingerprint ? await resolveFingerprint(request.source, request.epoch) === certificate.fingerprint256 : same(bindings.get(certificate.fingerprint256), request.source)
    if (!bound) throw new Error('peer identity mismatch')
    const members = await membership.list()
    if (!members.some(member => same(member, request.source)) || !members.some(member => same(member, identity))) throw new Error('peer membership unavailable')
    const owner = await authority.resolveOwner(request.noteId, request.epoch)
    if (!same(owner, identity) || owner.generation !== request.generation || request.epoch !== observedEpoch()) throw new Error('peer authority changed')
    return Object.freeze({ noteId: request.noteId, epoch: request.epoch, generation: request.generation, source: Object.freeze({ podUID: request.source.podUID, processBootID: request.source.processBootID }) })
  }
}

exports.createNotePeerAdmission = createNotePeerAdmission
