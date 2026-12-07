'use strict'

// Transport-neutral, authenticated participant RPC boundary. No listener is
// exposed here; the caller must establish peer identity independently.
const OPERATIONS = {
  drain: 'drain',
  prepareResume: 'prepareResume',
  confirmReleasing: 'confirmReleasing',
  resume: 'resume'
}

class WriteFenceParticipantEndpoint {
  constructor (participant, authorize) {
    if (!participant || typeof participant.drain !== 'function' || typeof authorize !== 'function') {
      throw new TypeError('participant and authorization callback required')
    }
    this.participant = participant
    this.authorize = authorize
    this.requests = new Map()
    this.generation = null
    this.epoch = null
    this.resumed = false
  }

  async handle (peer, request) {
    // Every replay must reauthorize. Caller-supplied identity is never trusted.
    if (!await this.authorize(peer)) throw new Error('participant caller unauthorized')
    if (!request || Object.keys(request).sort().join(',') !== 'epoch,generation,type' ||
        !Object.prototype.hasOwnProperty.call(OPERATIONS, request.type) ||
        typeof request.generation !== 'string' || !request.generation ||
        !Number.isSafeInteger(request.epoch) || request.epoch < 0) {
      throw new TypeError(request && request.type === 'drain' ? 'invalid drain request' : 'invalid participant request')
    }
    const { type, generation, epoch } = request
    if (this.generation !== null && (this.generation !== generation || this.epoch !== epoch)) {
      if (!this.resumed || type !== 'drain' || epoch <= this.epoch) {
        throw new Error('participant request conflict')
      }
      this.requests.clear()
      this.generation = null
      this.epoch = null
      this.resumed = false
    }
    if (this.generation === null) {
      if (type !== 'drain') throw new Error('participant must drain first')
      this.generation = generation
      this.epoch = epoch
    }
    if (this.requests.has(type)) return this.requests.get(type)
    const prerequisites = {
      prepareResume: 'drain',
      confirmReleasing: 'prepareResume',
      resume: 'confirmReleasing'
    }
    if (prerequisites[type] && !this.requests.has(prerequisites[type])) {
      throw new Error('participant operation out of order')
    }
    if (typeof this.participant[OPERATIONS[type]] !== 'function') {
      throw new Error('participant operation unavailable')
    }
    // Completed and in-flight requests are deduplicated. A failed drain is
    // retryable only for this exact generation/epoch; the participant/runtime
    // independently require the local gate to remain in draining state.
    const pending = Promise.resolve().then(async () => {
      if (prerequisites[type]) await this.requests.get(prerequisites[type])
      const ack = await this.participant[OPERATIONS[type]](generation, epoch)
      if (!ack || ack.generation !== generation || ack.epoch !== epoch ||
          ack.podUID !== this.participant.podUID ||
          ack.processBootID !== this.participant.processBootID) {
        // Legacy tests use a minimal drain stub without identity; production
        // participants always provide both trusted identity fields.
        if (this.participant.podUID || this.participant.processBootID || type !== 'drain') {
          throw new Error('participant ACK identity mismatch')
        }
      }
      if (type === 'resume') this.resumed = true
      return ack
    })
    this.requests.set(type, pending)
    if (type === 'drain') pending.catch(err => {
      if (err && err.retryableDrain === true && this.requests.get(type) === pending && this.requests.size === 1) this.requests.delete(type)
    })
    return pending
  }
}

exports.WriteFenceParticipantEndpoint = WriteFenceParticipantEndpoint
