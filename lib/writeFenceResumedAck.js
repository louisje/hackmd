'use strict'

const { validateReleaseReadyAcks } = require('./writeFenceReleaseReadyAck')

function validateResumedAcks (targets, acks, generation, epoch) {
  if (!Array.isArray(acks) || acks.some(ack => !ack || ack.phase !== 'resumed')) return false
  return validateReleaseReadyAcks(targets, acks.map(ack => ({ ...ack, phase: 'release-ready' })), generation, epoch)
}

exports.validateResumedAcks = validateResumedAcks
