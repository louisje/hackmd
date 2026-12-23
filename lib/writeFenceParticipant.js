'use strict'

const { validateFrozenAcks } = require('./writeFenceAck')

// Local-only participant adapter. Identity must be supplied by a trusted
// deployment source, not by a remote caller. No HTTP or Kubernetes wiring.
class WriteFenceParticipant {
  constructor (runtime, identity, store, resumeLocal = null, drainLocal = null, lifecycle = {}) {
    if (!runtime || typeof runtime.drain !== 'function' || typeof runtime.beginDrain !== 'function' || typeof runtime.status !== 'function' ||
        !identity || typeof identity.podUID !== 'string' || !identity.podUID ||
        typeof identity.processBootID !== 'string' || !identity.processBootID ||
        !store || typeof store.read !== 'function') {
      throw new TypeError('runtime and trusted participant identity required')
    }
    this.runtime = runtime
    this.store = store
    this.podUID = identity.podUID
    this.processBootID = identity.processBootID
    this.started = false
    this.drainAttempt = null
    this.resumeLocal = resumeLocal
    this.drainLocal = drainLocal
    this.lifecycle = lifecycle
    this.releaseReady = null
    this.resumePending = null
  }

  async verifyFence (generation, epoch) {
    const { record } = await this.store.read()
    if (record.epoch !== epoch || record.generation !== generation || record.phase !== 'draining') {
      throw new Error('participant persistent fence mismatch')
    }
  }

  async prepareResume (generation, epoch) {
    if (!this.started || typeof this.runtime.prepareResume !== 'function') {
      throw new Error('participant has not completed a drain')
    }
    if (typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) {
      throw new TypeError('valid generation and epoch required')
    }
    const { record } = await this.store.read()
    if (record.phase !== 'frozen' || record.epoch !== epoch || record.generation !== generation) {
      throw new Error('participant durable fence not frozen')
    }
    const gate = this.runtime.prepareResume(generation)
    if (!gate || gate.phase !== 'frozen' || gate.generation !== generation ||
        gate.activeWrites !== 0 || gate.persistenceErrors !== 0 ||
        !Array.isArray(gate.unresolvedErrors) || gate.unresolvedErrors.length !== 0) {
      throw new Error('participant not safely prepared to resume')
    }
    const { record: latest } = await this.store.read()
    if (latest.phase !== 'frozen' || latest.epoch !== epoch || latest.generation !== generation) {
      throw new Error('participant durable fence changed during prepare')
    }
    return { epoch, generation, podUID: this.podUID, processBootID: this.processBootID, phase: 'prepared' }
  }

  async confirmReleasing (generation, epoch) {
    if (!this.started || typeof this.runtime.prepareResume !== 'function') {
      throw new Error('participant has not completed a drain')
    }
    if (typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) {
      throw new TypeError('valid generation and epoch required')
    }
    const { record } = await this.store.read()
    if (!record || record.phase !== 'releasing' || record.epoch !== epoch || record.generation !== generation) {
      throw new Error('participant durable fence not releasing')
    }
    const gate = this.runtime.prepareResume(generation)
    if (!gate || gate.phase !== 'frozen' || gate.generation !== generation ||
        gate.activeWrites !== 0 || gate.persistenceErrors !== 0 ||
        !Array.isArray(gate.unresolvedErrors) || gate.unresolvedErrors.length !== 0) {
      throw new Error('participant not safely frozen during release')
    }
    const { record: latest } = await this.store.read()
    if (!latest || latest.phase !== 'releasing' || latest.epoch !== epoch || latest.generation !== generation) {
      throw new Error('participant durable fence changed during release')
    }
    this.releaseReady = { generation, epoch }
    return { epoch, generation, podUID: this.podUID, processBootID: this.processBootID, phase: 'release-ready' }
  }

  async resume (generation, epoch) {
    if (typeof this.resumeLocal !== 'function' || !this.releaseReady ||
        this.releaseReady.generation !== generation || this.releaseReady.epoch !== epoch) {
      throw new Error('participant has no matching release readiness')
    }
    if (!this.resumePending) {
      this.resumePending = Promise.resolve().then(async () => {
        const { record } = await this.store.read()
        if (!record || record.phase !== 'open' || record.epoch !== epoch || record.generation !== null) {
          throw new Error('participant durable fence not open at release epoch')
        }
        const status = await this.resumeLocal(generation, epoch)
        if (!status || status.phase !== 'resumed') throw new Error('participant did not resume')
        this.started = false
        this.drainAttempt = null
        return { generation, epoch, podUID: this.podUID, processBootID: this.processBootID, phase: 'resumed' }
      })
    }
    return this.resumePending
  }

  async drain (generation, epoch) {
    if (typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) {
      throw new TypeError('valid generation and epoch required')
    }
    const runtimeStatus = this.runtime.status()
    const retry = this.started && this.drainAttempt && this.drainAttempt.generation === generation && this.drainAttempt.epoch === epoch &&
      runtimeStatus && runtimeStatus.gate && runtimeStatus.gate.phase === 'draining' && runtimeStatus.gate.generation === generation &&
      runtimeStatus.gate.persistenceErrors === 0
    if (this.started && !retry) throw new Error('participant already drained')
    if (!this.started) {
      this.started = true
      this.drainAttempt = { generation, epoch }
      this.releaseReady = null
      this.resumePending = null
      // Close admission synchronously before the first asynchronous durable read.
      // A failed read must never leave the local gate accepting new writes.
      this.runtime.beginDrain(generation)
      if (typeof this.lifecycle.onDrainStart === 'function') await this.lifecycle.onDrainStart()
    }
    // Read independently from durable storage, not from controller input.
    // A retry never reopens admission and is limited to the exact draining generation/epoch.
    try {
      await this.verifyFence(generation, epoch)
      const result = this.drainLocal
        ? await this.drainLocal(generation, epoch)
        : await this.runtime.drain(generation)
      if (typeof this.lifecycle.onDrainEnd === 'function') await this.lifecycle.onDrainEnd()
      await this.verifyFence(generation, epoch)
      const gate = result && result.gate
      const ack = {
        generation: gate && gate.generation,
        epoch,
        podUID: this.podUID,
        processBootID: this.processBootID,
        phase: gate && gate.phase,
        activeWrites: gate && gate.activeWrites,
        persistenceErrors: gate && gate.persistenceErrors,
        unresolvedErrors: gate && gate.unresolvedErrors,
        dirty: result && result.dirty,
        revision: result && result.revision
      }
      if (!validateFrozenAcks([this], [ack], generation, epoch)) {
        throw new Error('participant did not safely freeze')
      }
      return ack
    } catch (err) {
      const status = this.runtime.status()
      if (status && status.gate && status.gate.phase === 'draining' && status.gate.generation === generation &&
          status.gate.persistenceErrors === 0) err.retryableDrain = true
      throw err
    }
  }
}

exports.WriteFenceParticipant = WriteFenceParticipant
