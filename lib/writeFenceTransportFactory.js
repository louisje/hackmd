'use strict'

const { WriteFenceParticipantEndpoint } = require('./writeFenceParticipantEndpoint')
const { createParticipantServer, createRemoteParticipant } = require('./writeFenceParticipantTransport')

function validatedCertificates (bindings) {
  if (!(bindings instanceof Map) || !bindings.size) throw new TypeError('controller certificates required')
  const certificates = new Map(bindings)
  for (const [fingerprint, owner] of certificates) {
    if (typeof fingerprint !== 'string' || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint) ||
        typeof owner !== 'string' || !owner) throw new TypeError('invalid controller certificate binding')
  }
  return certificates
}

function createAuthorizedParticipantServer ({ participant, leaseAdapter, tls, controllerCertificates }) {
  if (!participant || !participant.podUID || !participant.processBootID ||
      !leaseAdapter || typeof leaseAdapter.authorize !== 'function') {
    throw new TypeError('participant identity and lease adapter required')
  }
  let certificates = validatedCertificates(controllerCertificates)
  const endpoint = new WriteFenceParticipantEndpoint(participant, peer => leaseAdapter.authorize(peer))
  const server = createParticipantServer(endpoint, tls, (certificate, owner) => certificates.get(certificate.fingerprint256) === owner)
  server.rotateCredentials = (tls, bindings) => {
    if (!tls || !tls.key || !tls.cert || !tls.ca) throw new TypeError('mutual TLS required')
    const next = validatedCertificates(bindings)
    server.setSecureContext(tls)
    certificates = next
    server.closeAllConnections()
  }
  return server
}

// Resolve only exact durable membership identities, never caller-supplied URLs.
async function resolveRemoteParticipants ({ members, resolveOrigin, tls, getLease, timeoutMs }) {
  if (!Array.isArray(members) || typeof resolveOrigin !== 'function') throw new TypeError('membership and trusted resolver required')
  const seen = new Set()
  return Promise.all(members.map(async member => {
    if (!member || typeof member.podUID !== 'string' || !member.podUID ||
        typeof member.processBootID !== 'string' || !member.processBootID ||
        seen.has(member.podUID)) throw new Error('invalid or duplicate membership identity')
    seen.add(member.podUID)
    const identity = { podUID: member.podUID, processBootID: member.processBootID }
    const origin = await resolveOrigin(Object.freeze(identity))
    return createRemoteParticipant(identity, origin, tls, getLease, timeoutMs)
  }))
}

// Snapshot discovery before constructing the controller. Its existing durable
// membership checks remain authoritative throughout the operation.
async function createRemoteDurableController ({ control, membership, discoverOrigins, tls, timeoutMs }) {
  const { WriteFenceDurableController } = require('./writeFenceDurableController')
  const members = await membership.list()
  const resolveOrigin = await discoverOrigins(members)
  const participants = await resolveRemoteParticipants({
    members,
    resolveOrigin,
    tls,
    timeoutMs,
    getLease: () => {
      const status = control.status()
      if (status.phase !== 'active' || !['active', 'renewing'].includes(status.lease.phase)) throw new Error('controller lease inactive')
      return status.lease
    }
  })
  return new WriteFenceDurableController(control, participants, membership, timeoutMs)
}

exports.createRemoteDurableController = createRemoteDurableController
exports.createAuthorizedParticipantServer = createAuthorizedParticipantServer
exports.resolveRemoteParticipants = resolveRemoteParticipants
