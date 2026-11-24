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
    if (action.type === 'finishResume') {
      if (record.phase !== 'open' || record.epoch !== action.epoch || typeof this.adapter.finishRelease !== 'function') throw new Error('resume journal unavailable or epoch mismatch')
      return this.adapter.finishRelease(revision, record, owner, token, action)
    }
    const next = transitionFenceState(record, action)
    if (action.type === 'begin' && typeof this.adapter.pendingRelease === 'function' && (await this.adapter.pendingRelease()).length) throw new Error('pending release reconciliation required')
    let changed
    if (action.type === 'complete' && action.targets) {
      if (typeof this.adapter.compareAndSwapComplete !== 'function') throw new Error('atomic complete CAS unavailable')
      changed = await this.adapter.compareAndSwapComplete(revision, next, owner, token, action.targets, action.generation)
    } else {
      if (action.type === 'complete' && typeof this.adapter.compareAndSwapComplete === 'function') throw new Error('complete membership targets required')
      changed = await this.adapter.compareAndSwapWithLease(revision, next, owner, token)
    }
    if (!changed) {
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
