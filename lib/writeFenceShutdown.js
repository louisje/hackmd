'use strict'

// Local shutdown is not a distributed drain. Use only ordinary open-epoch
// writers, and never retire membership if persistence cannot be proved clean.
async function finishShutdown ({ gate, dirtyJob, revisionJob, retire, waitForDurableQueues, verifyDurableCheckpoints, timeoutMs = 4000 }) {
  let timer
  let expired = false
  const check = () => {
    if (expired) throw new Error('shutdown timed out')
    const status = gate.status()
    if (status.phase !== 'draining' || status.generation !== 'shutdown' ||
        status.activeWrites || status.persistenceErrors || status.unresolvedErrors.length) throw new Error('shutdown persistence unresolved')
  }
  try {
    await Promise.race([
      (async () => {
        await gate.waitForIdle(timeoutMs)
        if (waitForDurableQueues) await waitForDurableQueues()
        check()
        await dirtyJob.waitForInFlight()
        await revisionJob.waitForInFlight()
        check()
        await dirtyJob.flushDirtyNotes()
        check()
        if (verifyDurableCheckpoints) await verifyDurableCheckpoints()
        check()
        await revisionJob.flushRevisions()
        check()
        const dirty = dirtyJob.getDrainStatus()
        const revision = revisionJob.getDrainStatus()
        if (dirty.activeDirtyNoteWrites || dirty.pendingDirtyNotes || revision.activeRevisionWrites || revision.persistenceErrors) throw new Error('shutdown background writes unresolved')
        await retire()
      })(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error('shutdown timed out')) }, timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Shared by app.js and process-level signal tests. Close admission before
// any asynchronous work; duplicate signals cannot launch a second retirement.
function createDurableShutdownHandler ({ gate, closeAdmission, stopJobs, disconnectClients, dirtyJob, revisionJob, retire, waitForDurableQueues, verifyDurableCheckpoints, exit, onError, timeoutMs }) {
  let terminating = false
  return function () {
    if (terminating) return
    terminating = true
    try {
      if (gate.status().phase === 'resumed') gate.begin('shutdown')
      closeAdmission()
      stopJobs()
      disconnectClients()
      return finishShutdown({ gate, dirtyJob, revisionJob, retire, waitForDurableQueues, verifyDurableCheckpoints, timeoutMs }).then(() => exit(0), err => {
        onError(err)
        exit(1)
      })
    } catch (err) {
      onError(err)
      exit(1)
    }
  }
}

exports.createDurableShutdownHandler = createDurableShutdownHandler
exports.finishShutdown = finishShutdown
