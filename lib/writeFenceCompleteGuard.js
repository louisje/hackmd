'use strict'

const { normalizeMembership, sameMembership } = require('./writeFenceMembership')

// Read-only preflight. A valid result is NOT authorization to transition to
// open: participants can restart or lose their frozen state after this read.
async function inspectWriteFenceComplete (control, participants, membership, generation, epoch) {
  if (!control || typeof control.status !== 'function' || !control.store || typeof control.store.read !== 'function' ||
      !Array.isArray(participants) || !participants.length || !membership || typeof membership.list !== 'function' ||
      typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new TypeError('complete preflight requires control, membership, generation and epoch')
  }
  if (control.status().phase !== 'active') throw new Error('controller lease is not active')
  const targets = normalizeMembership(participants)
  if (!sameMembership(targets, await membership.list())) throw new Error('complete membership mismatch')
  const { record } = await control.store.read()
  if (!record || record.phase !== 'releasing' || record.epoch !== epoch || record.generation !== generation) {
    throw new Error('durable fence is not releasing at requested epoch')
  }
  if (control.status().phase !== 'active') throw new Error('controller lease lost during complete preflight')
  if (!sameMembership(targets, participants) || !sameMembership(targets, await membership.list())) {
    throw new Error('complete membership changed during preflight')
  }
  return Object.freeze({ epoch, generation, participants: targets.length, completeAuthorized: false, prototypeOnly: true })
}

exports.inspectWriteFenceComplete = inspectWriteFenceComplete
