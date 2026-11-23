'use strict'

const { randomUUID } = require('crypto')

// Process-local identity for an opt-in Kubernetes participant. POD_UID must
// come from the Downward API (metadata.uid), not a caller-supplied request.
// Environment variables alone are not authentication: a controller must
// independently verify membership and authenticate the transport.
function createWriteFencePodIdentity (env = process.env, newBootID = randomUUID) {
  const podUID = env.HACKMD_POD_UID
  if (typeof podUID !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(podUID)) {
    throw new Error('valid Kubernetes HACKMD_POD_UID required (Downward API metadata.uid)')
  }
  const processBootID = newBootID()
  if (typeof processBootID !== 'string' || !processBootID) throw new Error('invalid process boot ID')
  return Object.freeze({ podUID, processBootID })
}

// Created only on first explicit use, and reused throughout this process.
let processIdentity
function getWriteFencePodIdentity () {
  if (!processIdentity) processIdentity = createWriteFencePodIdentity()
  return processIdentity
}

exports.createWriteFencePodIdentity = createWriteFencePodIdentity
exports.getWriteFencePodIdentity = getWriteFencePodIdentity
