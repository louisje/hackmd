'use strict'

function validatePreparedAcks (targets, acks, generation, epoch) {
  if (!Array.isArray(targets) || !targets.length || !Array.isArray(acks) ||
      typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) return false
  const expected = new Map()
  for (const target of targets) {
    if (!target || !target.podUID || !target.processBootID || expected.has(target.podUID)) return false
    expected.set(target.podUID, target.processBootID)
  }
  if (acks.length !== expected.size) return false
  const seen = new Set()
  for (const ack of acks) {
    if (!ack || !expected.has(ack.podUID) || seen.has(ack.podUID) ||
        expected.get(ack.podUID) !== ack.processBootID || ack.phase !== 'prepared' ||
        ack.generation !== generation || ack.epoch !== epoch) return false
    seen.add(ack.podUID)
  }
  return true
}

exports.validatePreparedAcks = validatePreparedAcks
