'use strict'

const { transitionFenceState, mayAdmitWrites, validateFenceState } = require('./writeFenceState')

// Adapter contract: read() -> {record, revision}; compareAndSwap(revision,
// nextRecord) -> boolean. Both must be linearizable and durable in production.
// No adapter is shipped here; in-memory storage is not a safe substitute.
class WriteFenceStore {
  constructor (adapter) {
    if (!adapter || typeof adapter.read !== 'function' || typeof adapter.compareAndSwap !== 'function') {
      throw new TypeError('durable CAS adapter required')
    }
    this.adapter = adapter
  }

  async read () {
    const snapshot = await this.adapter.read()
    if (!snapshot || !validateFenceState(snapshot.record) || snapshot.revision == null) {
      throw new Error('fence state unavailable or invalid')
    }
    return snapshot
  }

  async transition (action) {
    const { record, revision } = await this.read()
    const next = transitionFenceState(record, action)
    if (!await this.adapter.compareAndSwap(revision, next)) throw new Error('fence CAS conflict')
    return next
  }

  async transitionWithLease (action, owner, token) {
    if (typeof this.adapter.compareAndSwapWithLease !== 'function') throw new Error('lease-guarded CAS unavailable')
    const { record, revision } = await this.read()
    const next = transitionFenceState(record, action)
    if (!await this.adapter.compareAndSwapWithLease(revision, next, owner, token)) {
      throw new Error('fence CAS conflict or controller lease lost')
    }
    return next
  }

  async canAdmit (observedEpoch) {
    try {
      const { record } = await this.read()
      return mayAdmitWrites(record, observedEpoch)
    } catch (_) {
      return false
    }
  }
}

exports.WriteFenceStore = WriteFenceStore
