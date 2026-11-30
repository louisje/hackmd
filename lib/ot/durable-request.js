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

  // Plan only: keep the pending request intact until the caller has verified
  // the current connection and installed the authoritative revision.
  reconcile (result, baseDocument, localDocument, state, revision) {
    const pending = this.retry()
    if (!result || result.rejected || typeof result.generation !== 'string' ||
        result.generation === pending.generation || !Number.isSafeInteger(result.revision) ||
        result.revision < 0 || typeof result.str !== 'string' ||
        typeof baseDocument !== 'string' || revision !== pending.baseRevision || !state.outstanding) {
      throw new Error('unsafe generation reconciliation')
    }
    const after = state.outstanding.apply(baseDocument)
    if (JSON.stringify(state.outstanding.toJSON()) !== JSON.stringify(pending.operation) ||
        (state.buffer ? state.buffer.apply(after) : after) !== localDocument) {
      throw new Error('local operation base changed')
    }
    if (result.receipt) {
      if (result.receipt.generation !== pending.generation ||
          result.receipt.revision !== pending.baseRevision + 1 || result.str !== after) {
        throw new Error('committed operation requires manual reconciliation')
      }
      return { committed: true, next: state.buffer || null }
    }
    if (result.receipt !== null || result.str !== baseDocument) throw new Error('uncommitted operation base mismatch')
    return { committed: false, next: state.outstanding }
  }

  acknowledge (receipt) {
    if (!this.pending || receipt.operationId !== this.pending.operationId || receipt.generation !== this.pending.generation) throw new Error('receipt requires reconciliation')
    this.pending = null
  }
}

module.exports = DurableRequest
