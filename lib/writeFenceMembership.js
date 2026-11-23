'use strict'

// Independently fetched membership is a control-plane check, not writer fencing.
function normalizeMembership (members) {
  if (!Array.isArray(members) || !members.length) throw new Error('empty membership')
  const seen = new Set()
  return members.map(member => {
    if (!member || typeof member.podUID !== 'string' || !member.podUID ||
        typeof member.processBootID !== 'string' || !member.processBootID) throw new Error('invalid member identity')
    if (seen.has(member.podUID)) throw new Error('duplicate Pod UID')
    seen.add(member.podUID)
    return { podUID: member.podUID, processBootID: member.processBootID }
  }).sort((a, b) => a.podUID.localeCompare(b.podUID))
}

function sameMembership (a, b) {
  try {
    const left = normalizeMembership(a)
    const right = normalizeMembership(b)
    return left.length === right.length && left.every((member, i) =>
      member.podUID === right[i].podUID && member.processBootID === right[i].processBootID)
  } catch (_) {
    return false
  }
}

exports.normalizeMembership = normalizeMembership
exports.sameMembership = sameMembership
