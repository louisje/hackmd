'use strict'

const { validateFenceState } = require('./writeFenceState')

// Read-only startup reconciliation; never automatically reopen a durable fence.
async function inspectWriteFenceRecovery (store) {
  if (!store || typeof store.read !== 'function') throw new TypeError('durable fence store required')
  const { record } = await store.read()
  if (!validateFenceState(record)) throw new Error('invalid durable fence state')
  const pending = store.adapter && typeof store.adapter.pendingRelease === 'function' ? await store.adapter.pendingRelease() : []
  return Object.freeze({
    epoch: record.epoch,
    generation: record.generation,
    phase: record.phase,
    canBeginDrain: record.phase === 'open' && pending.length === 0,
    manualReconciliationRequired: record.phase !== 'open' || pending.length > 0,
    ...(pending.length ? { pendingRelease: pending } : {})
  })
}

exports.inspectWriteFenceRecovery = inspectWriteFenceRecovery
