'use strict'

// Retain only idempotent Author intents captured by admitted OT operations.
// Never replay arbitrary callbacks or non-idempotent authorship operations.
class DeferredAuthors {
  constructor () {
    this.pending = new Map()
  }

  remember (key, intent) {
    if (!this.pending.has(key)) this.pending.set(key, Object.freeze({ ...intent }))
  }

  async flush (run, persist, resolve) {
    if (typeof run !== 'function') return
    for (const [key, intent] of this.pending) {
      await persist(intent, run)
      resolve(key)
      this.pending.delete(key)
    }
  }
}

exports.DeferredAuthors = DeferredAuthors
