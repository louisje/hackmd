'use strict'

/**
 * Single-process drain orchestration. Not a complete snapshot fence: callers
 * must first ensure all writers and storage paths are covered and coordinate
 * every pod before treating a frozen state as snapshot-safe.
 */
class WriteDrainCoordinator {
  constructor (gate, dirtyNoteJob, revisionJob, timeoutMs = 60000, flushDeferredAuthors = null, waitForDurableQueues = null, verifyDurableCheckpoints = null, waitForGlobalCheckpoints = null, recoverPendingRetiredNotes = null, waitForDrainReady = null) {
    this.gate = gate
    this.dirtyNoteJob = dirtyNoteJob
    this.revisionJob = revisionJob
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('positive timeout required')
    this.timeoutMs = timeoutMs
    this.flushDeferredAuthors = flushDeferredAuthors
    this.waitForDurableQueues = waitForDurableQueues
    this.verifyDurableCheckpoints = verifyDurableCheckpoints
    this.waitForGlobalCheckpoints = waitForGlobalCheckpoints
    this.recoverPendingRetiredNotes = recoverPendingRetiredNotes
    this.waitForDrainReady = waitForDrainReady
  }

  async bounded (operation, label, { persistence = true } = {}) {
    let timer
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(label + ' timed out')), this.timeoutMs)
        })
      ])
    } catch (err) {
      if (persistence) this.gate.reportPersistenceError()
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  prepareResume (generation) {
    const status = this.gate.status()
    if (status.phase !== 'frozen' || status.generation !== generation || status.activeWrites !== 0) {
      throw new Error('resume requires matching frozen generation')
    }
    return status
  }

  resume (generation) {
    this.prepareResume(generation)
    const status = this.gate.resume(generation)
    if (this.dirtyNoteJob.start) this.dirtyNoteJob.start()
    if (this.revisionJob.start) this.revisionJob.start()
    return status
  }

  async drain (generation, alreadyBegun = false, scope = null) {
    try {
      return await this.drainLocal(generation, alreadyBegun, scope)
    } finally {
      if (scope) scope.revoke()
    }
  }

  async drainLocal (generation, alreadyBegun, scope) {
    if (!alreadyBegun) this.gate.begin(generation)
    else if (this.gate.status().phase !== 'draining' || this.gate.status().generation !== generation) {
      throw new Error('preblocked drain generation mismatch')
    }
    // Disable periodic submissions before waiting for already-running jobs.
    // Explicit flush methods below remain available while draining.
    if (this.dirtyNoteJob.stop) this.dirtyNoteJob.stop()
    if (this.revisionJob.stop) this.revisionJob.stop()
    // Admitted OT/HTTP operations and their registered deferred tasks.
    await this.gate.waitForIdle(this.timeoutMs)
    // Explicitly verify every per-Note durable OT queue after admission closes.
    // A poisoned queue must never be treated as a successfully drained Note.
    if (this.waitForDurableQueues) await this.bounded(() => this.waitForDurableQueues(), 'durable OT queue wait')
    // A background timer can have started before admission was closed.
    await this.bounded(() => this.dirtyNoteJob.waitForInFlight(), 'dirty note wait')
    await this.bounded(() => this.revisionJob.waitForInFlight(), 'revision wait')
    if (scope && this.flushDeferredAuthors) await this.bounded(() => this.flushDeferredAuthors(scope.run), 'deferred author flush')
    await this.bounded(() => this.dirtyNoteJob.flushDirtyNotes(scope && scope.run), 'dirty note flush')
    if (this.verifyDurableCheckpoints) await this.bounded(() => this.verifyDurableCheckpoints(scope && scope.run), 'durable checkpoint verification')
    if (scope && this.recoverPendingRetiredNotes) await this.bounded(() => this.recoverPendingRetiredNotes(scope), 'retired Note recovery')
    if (scope && this.waitForGlobalCheckpoints) await this.bounded(() => this.waitForGlobalCheckpoints(scope.run), 'global durable checkpoint barrier')
    if (scope && this.waitForDrainReady) await this.bounded(() => this.waitForDrainReady(scope), 'distributed drain readiness', { persistence: false })
    // Force a final revision pass, bypassing periodic age/sleep heuristics.
    await this.bounded(() => this.revisionJob.flushRevisions(scope && scope.run), 'revision flush')
    const dirty = this.dirtyNoteJob.getDrainStatus()
    const revision = this.revisionJob.getDrainStatus()
    // Only reconcile queue-full incidents when the same note is still
    // present and its persistence has been verified by the dirty flush.
    if (!dirty.activeDirtyNoteWrites && !dirty.pendingDirtyNotes && this.dirtyNoteJob.isNoteClean) {
      for (const key of this.gate.status().unresolvedErrors) {
        if (key.startsWith('disconnect:') && this.dirtyNoteJob.isNoteClean(key.slice('disconnect:'.length))) {
          this.gate.resolveUnresolved(key)
        }
      }
    }
    if (dirty.activeDirtyNoteWrites || dirty.pendingDirtyNotes || revision.activeRevisionWrites || revision.persistenceErrors) {
      throw new Error('background writes not safely drained')
    }
    if (scope) await this.bounded(() => scope.finish(), 'drain scope finish')
    // On failure the gate remains draining (fail closed).
    return { gate: this.gate.freeze(generation), dirty, revision }
  }

  status () {
    return { gate: this.gate.status(), dirty: this.dirtyNoteJob.getDrainStatus(), revision: this.revisionJob.getDrainStatus() }
  }
}

exports.WriteDrainCoordinator = WriteDrainCoordinator
