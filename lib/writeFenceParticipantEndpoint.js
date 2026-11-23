'use strict'

// Transport-neutral endpoint. The caller MUST authenticate and authorize the
// peer before invoking handle(); this class never accepts caller-provided Pod
// identity and does not expose a network listener.
class WriteFenceParticipantEndpoint {
  constructor (participant, authorize) {
    if (!participant || typeof participant.drain !== 'function' || typeof authorize !== 'function') {
      throw new TypeError('participant and authorization callback required')
    }
    this.participant = participant
    this.authorize = authorize
    this.request = null
    this.pending = null
  }

  async handle (peer, request) {
    // Authorization is checked on EVERY request, including duplicates.
    if (!await this.authorize(peer)) throw new Error('participant caller unauthorized')
    if (!request || Object.keys(request).sort().join(',') !== 'epoch,generation,type' ||
        request.type !== 'drain' || typeof request.generation !== 'string' || !request.generation ||
        !Number.isSafeInteger(request.epoch) || request.epoch < 0) {
      throw new TypeError('invalid drain request')
    }
    const key = JSON.stringify([request.generation, request.epoch])
    if (this.request !== null) {
      if (key !== this.request) throw new Error('participant drain request conflict')
      return this.pending
    }
    this.request = key
    // Cache both successful and rejected promises: failure is fail-closed and
    // never triggers a second local drain after a retry or lost response.
    this.pending = Promise.resolve().then(() => this.participant.drain(request.generation, request.epoch))
    return this.pending
  }
}

exports.WriteFenceParticipantEndpoint = WriteFenceParticipantEndpoint
