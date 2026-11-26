'use strict'

// Keep the wire request independent of the mutable OT outstanding state.
class DurableRequest {
  constructor (createId) {
    this.createId = createId
    this.pending = null
  }

  begin (generation, revision, operation) {
    if (this.pending) throw new Error('outstanding durable request exists')
    const original = Object.freeze(JSON.parse(JSON.stringify(operation)))
    this.pending = Object.freeze({ generation, baseRevision: revision, operation: original, operationId: this.createId() })
    return this.pending
  }

  retry () {
    if (!this.pending) throw new Error('no outstanding durable request')
    return this.pending
  }

  acknowledge (receipt) {
    if (!this.pending || receipt.operationId !== this.pending.operationId || receipt.generation !== this.pending.generation) throw new Error('receipt requires reconciliation')
    this.pending = null
  }
}

module.exports = DurableRequest
