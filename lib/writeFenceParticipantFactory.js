'use strict'

const { WriteFenceParticipant } = require('./writeFenceParticipant')
const { getWriteFencePodIdentity } = require('./writeFencePodIdentity')

// Explicit opt-in factory. No startup side effects, transport or auto-enable.
function createWriteFenceParticipant (runtime, store, identity = getWriteFencePodIdentity()) {
  return new WriteFenceParticipant(runtime, identity, store)
}

exports.createWriteFenceParticipant = createWriteFenceParticipant
