'use strict'

const { mayAdmitWrites } = require('./writeFenceState')

// Explicit bootstrap gate for a future durable writer-side fence. No automatic
// integration with HTTP/Socket.IO yet: a one-time read is NOT a safe ongoing
// admission permit, and does not close the read-to-write TOCTOU window.
class WriteFenceStartupGuard {
  constructor (store) {
    if (!store || typeof store.read !== 'function') throw new TypeError('fence store required')
    this.store = store
    this.phase = 'unverified'
    this.epoch = null
    this.version = 0
  }

  status () {
    return { phase: this.phase, epoch: this.epoch }
  }

  async verify (expectedEpoch) {
    // Fail closed immediately, including during re-verification. Concurrent
    // verification requests cannot override the result of a later attempt.
    const version = ++this.version
    this.phase = 'unverified'
    this.epoch = null
    try {
      const { record } = await this.store.read()
      if (version !== this.version) throw new Error('superseded fence verification')
      if ((expectedEpoch !== undefined && record.epoch !== expectedEpoch) || !mayAdmitWrites(record, record.epoch)) throw new Error('persistent write fence not open')
      this.epoch = record.epoch
      this.phase = 'verified'
      return this.status()
    } catch (err) {
      if (version === this.version) {
        this.phase = 'blocked'
        this.epoch = null
      }
      throw err
    }
  }

  canStartWriters () {
    return this.phase === 'verified' && Number.isSafeInteger(this.epoch)
  }

  block () {
    this.version++
    this.phase = 'blocked'
    this.epoch = null
  }
}

exports.WriteFenceStartupGuard = WriteFenceStartupGuard
