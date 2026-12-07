'use strict'

const { writeDrainGate } = require('./writeDrain')
const { WriteDrainCoordinator } = require('./writeDrainCoordinator')

// Process-local coordinator. This module does not expose an HTTP endpoint or
// authorize a distributed snapshot; the caller must orchestrate all Pods.
function createWriteDrainRuntime (realtime, gate = writeDrainGate, timeoutMs = 60000) {
  const coordinator = new WriteDrainCoordinator(gate, realtime.updateDirtyNoteJob, realtime.saveRevisionJob, timeoutMs, realtime.flushDeferredAuthors, realtime.waitForDurableQueues, realtime.verifyDurableCheckpoints, realtime.waitForGlobalCheckpoints, realtime.recoverPendingRetiredNotes, realtime.waitForDrainReady)
  let draining = null
  let preblockedGeneration = null

  return {
    status: () => coordinator.status(),
    beginDrain (generation) {
      if (draining || preblockedGeneration !== null) throw new Error('drain already active')
      gate.begin(generation)
      preblockedGeneration = generation
      return gate.status()
    },
    drain (generation, scope = null) {
      if (draining || (preblockedGeneration !== null
        ? preblockedGeneration !== generation || gate.status().phase !== 'draining'
        : gate.status().phase !== 'resumed')) return Promise.reject(new Error('drain already active'))
      // Set the pending promise synchronously; coordinator.drain() closes
      // admission before its first await. A failed same-generation drain may
      // be retried while the gate remains fail-closed in draining state.
      const pending = coordinator.drain(generation, preblockedGeneration === generation, scope)
      draining = pending
      pending.catch(() => {
        const status = gate.status()
        if (draining === pending && status.phase === 'draining' && status.generation === generation && status.persistenceErrors === 0) {
          draining = null
          if (preblockedGeneration === null) preblockedGeneration = generation
        }
      })
      return pending
    },
    prepareResume (generation) {
      if (draining && gate.status().phase !== 'frozen') throw new Error('drain has not safely frozen')
      return coordinator.prepareResume(generation)
    },
    resume (generation) {
      if (draining && gate.status().phase !== 'frozen') throw new Error('drain has not safely frozen')
      const status = coordinator.resume(generation)
      draining = null
      preblockedGeneration = null
      return status
    }
  }
}

exports.createWriteDrainRuntime = createWriteDrainRuntime
