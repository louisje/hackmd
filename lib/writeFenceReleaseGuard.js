'use strict'

const { normalizeMembership, sameMembership } = require('./writeFenceMembership')

// Read-only preflight for a future two-phase resume protocol. This does NOT
// release the durable fence or permit local writes to resume.
async function inspectWriteFenceRelease (control, participants, membership, generation, epoch) {
  if (!control || typeof control.status !== 'function' || !control.store || typeof control.store.read !== 'function' ||
      !Array.isArray(participants) || !participants.length || !membership || typeof membership.list !== 'function' ||
      typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new TypeError('release preflight requires control, membership, generation and epoch')
  }
  if (control.status().phase !== 'active') throw new Error('controller lease is not active')
  const targets = normalizeMembership(participants)
  if (!sameMembership(targets, await membership.list())) throw new Error('release membership mismatch')
  const { record } = await control.store.read()
  if (record.phase !== 'frozen' || record.epoch !== epoch || record.generation !== generation) {
    throw new Error('durable fence is not frozen at requested epoch')
  }
  if (control.status().phase !== 'active') throw new Error('controller lease lost during release preflight')
  if (!sameMembership(targets, participants) || !sameMembership(targets, await membership.list())) {
    throw new Error('release membership changed during preflight')
  }
  return Object.freeze({ epoch, generation, participants: targets.length, readyForResumeProtocol: true, prototypeOnly: true })
}

exports.inspectWriteFenceRelease = inspectWriteFenceRelease
