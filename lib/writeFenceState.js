'use strict'

// Deterministic transition model. The adapter must provide durable, linearizable
// compare-and-swap; this module alone cannot fence database or object writes.
const phases = new Set(['open', 'draining', 'frozen', 'releasing', 'failed'])

function validate (record) {
  return !!(record && Number.isSafeInteger(record.epoch) && record.epoch >= 0 &&
    phases.has(record.phase) &&
    (record.phase === 'open'
      ? record.generation === null
      : typeof record.generation === 'string' && record.generation.length > 0))
}

function transition (record, action) {
  if (!validate(record) || !action || typeof action !== 'object') throw new Error('invalid fence state or action')
  const next = { ...record }
  if (action.type === 'begin') {
    if (record.phase !== 'open' || !Number.isSafeInteger(action.epoch) ||
        action.epoch <= record.epoch || typeof action.generation !== 'string' || !action.generation) {
      throw new Error('invalid begin transition')
    }
    next.phase = 'draining'
    next.epoch = action.epoch
    next.generation = action.generation
  } else if (action.type === 'freeze') {
    if (record.phase !== 'draining' || action.epoch !== record.epoch || action.generation !== record.generation) {
      throw new Error('invalid freeze transition')
    }
    next.phase = 'frozen'
  } else if (action.type === 'release') {
    if (record.phase !== 'frozen' || action.epoch !== record.epoch || action.generation !== record.generation) {
      throw new Error('invalid release transition')
    }
    next.phase = 'releasing'
  } else if (action.type === 'complete') {
    if (record.phase !== 'releasing' || action.epoch !== record.epoch || action.generation !== record.generation) {
      throw new Error('invalid complete transition')
    }
    next.phase = 'open'
    next.generation = null
  } else if (action.type === 'fail') {
    if (record.phase === 'open' || action.epoch !== record.epoch || action.generation !== record.generation) {
      throw new Error('invalid fail transition')
    }
    next.phase = 'failed'
  } else {
    throw new Error('unknown fence action')
  }
  return next
}

function mayAdmitWrites (record, observedEpoch) {
  return validate(record) && record.phase === 'open' && record.epoch === observedEpoch
}

exports.validateFenceState = validate
exports.transitionFenceState = transition
exports.mayAdmitWrites = mayAdmitWrites
