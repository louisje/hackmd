'use strict'

// Pure validation only. A valid ACK set is necessary but NOT sufficient for
// snapshot safety: membership, leases, boot identity and external writers
// must also be fenced by a distributed control plane.
function validateFrozenAcks (targets, acks, generation, epoch) {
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
        expected.get(ack.podUID) !== ack.processBootID ||
        ack.generation !== generation || ack.epoch !== epoch || ack.phase !== 'frozen' ||
        ack.activeWrites !== 0 || ack.persistenceErrors !== 0 ||
        !Array.isArray(ack.unresolvedErrors) || ack.unresolvedErrors.length !== 0 ||
        !ack.dirty || ack.dirty.activeDirtyNoteWrites !== 0 || ack.dirty.pendingDirtyNotes !== 0 ||
        !ack.revision || ack.revision.activeRevisionWrites !== 0 || ack.revision.persistenceErrors !== 0) return false
    seen.add(ack.podUID)
  }
  return true
}

exports.validateFrozenAcks = validateFrozenAcks
