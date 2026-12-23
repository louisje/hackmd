'use strict'

const { WriteFenceParticipant } = require('./writeFenceParticipant')
const { createDrainScope } = require('./writeFenceDrainScope')
const { getWriteFencePodIdentity } = require('./writeFencePodIdentity')

// Explicit opt-in factory. No startup side effects, transport or auto-enable.
function createWriteFenceParticipant (runtime, store, identity = getWriteFencePodIdentity()) {
  return new WriteFenceParticipant(runtime, identity, store)
}

// Reverify the exact durable epoch before opening local admission. A shutdown
// racing the asynchronous verification must not reopen the local gate.
function createProductionParticipant (runtime, store, identity, writer, isStopping, lifecycle = {}) {
  if (!writer || typeof writer.verify !== 'function' || typeof writer.block !== 'function' ||
      typeof runtime.resume !== 'function' || typeof isStopping !== 'function') throw new TypeError('production resume dependencies required')
  return new WriteFenceParticipant(runtime, identity, store, async (generation, epoch) => {
    try {
      if (isStopping()) throw new Error('participant stopping')
      runtime.prepareResume(generation)
      const verified = await writer.verify(epoch)
      if (isStopping() || !verified || verified.phase !== 'verified' || verified.epoch !== epoch) throw new Error('participant resume interrupted')
      return runtime.resume(generation)
    } catch (err) {
      writer.block()
      throw err
    }
  }, async (generation, epoch) => {
    const scope = createDrainScope(writer.writer, epoch, generation, expected => {
      const gate = runtime.status().gate
      return !isStopping() && gate && gate.phase === 'draining' && gate.generation === expected
    })
    try {
      if (isStopping()) throw new Error('participant stopping')
      const result = await runtime.drain(generation, scope)
      if (isStopping()) throw new Error('participant stopping')
      return result
    } finally {
      scope.revoke()
      writer.block()
    }
  }, lifecycle)
}

exports.createProductionParticipant = createProductionParticipant
exports.createWriteFenceParticipant = createWriteFenceParticipant
