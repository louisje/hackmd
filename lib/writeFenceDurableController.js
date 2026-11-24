'use strict'

const { validateFrozenAcks } = require('./writeFenceAck')
const { normalizeMembership, sameMembership } = require('./writeFenceMembership')
const { inspectWriteFenceRecovery } = require('./writeFenceRecoveryGuard')
const { inspectWriteFenceRelease } = require('./writeFenceReleaseGuard')
const { validatePreparedAcks } = require('./writeFencePreparedAck')
const { validateReleaseReadyAcks } = require('./writeFenceReleaseReadyAck')
const { inspectWriteFenceComplete } = require('./writeFenceCompleteGuard')
const { validateResumedAcks } = require('./writeFenceResumedAck')

// Control-plane prototype: requires a durable lease-backed control session.
// Participants are injected; never exposed as a production HTTP endpoint.
class WriteFenceDurableController {
  constructor (control, participants, membership, participantTimeoutMs = 60000) {
    if (!control || typeof control.start !== 'function' || typeof control.transition !== 'function' ||
        typeof control.failClosed !== 'function' || !Array.isArray(participants) || (!participants.length && !(membership && membership.atomicCompleteCAS)) ||
        !membership || typeof membership.list !== 'function') {
      throw new TypeError('durable control session and participants required')
    }
    if (!Number.isSafeInteger(participantTimeoutMs) || participantTimeoutMs <= 0) {
      throw new TypeError('positive participant timeout required')
    }
    this.participantTimeoutMs = participantTimeoutMs
    this.control = control
    this.participants = participants
    this.membership = membership
    this.running = false
  }

  async start () {
    await this.control.start()
    try {
      const recovery = await inspectWriteFenceRecovery(this.control.store)
      if (!recovery.canBeginDrain) throw new Error('persistent fence requires manual reconciliation before new drain')
      return recovery
    } catch (err) {
      this.control.failClosed()
      throw err
    }
  }

  // Explicit takeover entrypoint: only an already committed open epoch can
  // be recovered here. Never repeat complete or infer missing ACKs.
  async recoverPendingRelease () {
    await this.control.start()
    try {
      const recovery = await inspectWriteFenceRecovery(this.control.store)
      const pending = recovery.pendingRelease
      if (recovery.phase !== 'open' || !pending || pending.length !== 1 || pending[0].epoch !== recovery.epoch) throw new Error('no recoverable open release')
      const { generation, epoch, targets } = pending[0]
      const original = normalizeMembership(targets)
      const members = await this.membership.list()
      if (Array.isArray(members) && members.length === 0 && this.participants.length === 0 && this.membership.atomicCompleteCAS) {
        await this.control.transition({ type: 'finishResume', generation, epoch, acks: [] })
        return { generation, epoch, acks: [], phase: 'resumed', prototypeOnly: true }
      }
      const current = normalizeMembership(members)
      if (!sameMembership(current, this.participants) || current.some(member => !original.some(target => target.podUID === member.podUID && target.processBootID === member.processBootID))) throw new Error('recovery membership mismatch')
      // The final PostgreSQL transaction independently checks tombstones for
      // every missing original target. Never rewrite the journal targets.
      if (!this.membership.atomicCompleteCAS && !sameMembership(original, current)) throw new Error('recovery membership mismatch')
      return await this.resumeOpened(generation, epoch, current)
    } catch (err) {
      this.control.failClosed()
      throw err
    }
  }

  // Explicit abort of an interrupted capture, not a continuation of its data.
  // Draining generations must first finish the original drain. Every live
  // participant must still prove readiness through the normal release protocol.
  async recoverFrozen () {
    await this.control.start()
    try {
      const { record } = await this.control.store.read()
      const { phase, generation, epoch } = record
      if (!['draining', 'frozen', 'releasing'].includes(phase)) throw new Error('no recoverable frozen generation')
      if (phase === 'draining') await this.finishDrain(generation, epoch)
      if (phase !== 'releasing') await this.beginRelease(generation, epoch)
      await this.confirmReleasing(generation, epoch)
      const opened = await this.completeRelease(generation, epoch)
      return await this.resumeOpened(generation, epoch, opened.targets)
    } catch (err) {
      this.control.failClosed()
      throw err
    }
  }

  async boundedParticipant (operation) {
    let timer
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('participant drain timed out')), this.participantTimeoutMs)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  drainParticipant (node, generation, epoch) {
    return this.boundedParticipant(() => node.runtime.drain(generation, epoch))
  }

  async prepareResume (generation, epoch) {
    if (this.running || this.control.status().phase !== 'active') throw new Error('controller not active')
    this.running = true
    try {
      await inspectWriteFenceRelease(this.control, this.participants, this.membership, generation, epoch)
      const targets = normalizeMembership(this.participants)
      const results = await Promise.allSettled(this.participants.map(node =>
        this.boundedParticipant(() => node.runtime.prepareResume(generation, epoch))))
      const acks = results.map(result => result.status === 'fulfilled' ? result.value : null)
      if (!validatePreparedAcks(targets, acks, generation, epoch) ||
          this.control.status().phase !== 'active' ||
          !sameMembership(targets, this.participants) ||
          !sameMembership(targets, await this.membership.list())) {
        throw new Error('distributed resume preparation failed; manual reconciliation required')
      }
      await inspectWriteFenceRelease(this.control, this.participants, this.membership, generation, epoch)
      return { epoch, generation, acks, preparedOnly: true, prototypeOnly: true }
    } catch (err) {
      this.control.failClosed()
      throw err
    } finally {
      this.running = false
    }
  }

  // One-way durable transition. Never resumes any local writer; a separate
  // authenticated, epoch-fenced protocol is required before completing release.
  async beginRelease (generation, epoch) {
    if (this.running || this.control.status().phase !== 'active') throw new Error('controller not active')
    this.running = true
    try {
      await inspectWriteFenceRelease(this.control, this.participants, this.membership, generation, epoch)
      const targets = normalizeMembership(this.participants)
      const results = await Promise.allSettled(this.participants.map(node =>
        this.boundedParticipant(() => node.runtime.prepareResume(generation, epoch))))
      const acks = results.map(result => result.status === 'fulfilled' ? result.value : null)
      if (!validatePreparedAcks(targets, acks, generation, epoch) ||
          this.control.status().phase !== 'active' ||
          !sameMembership(targets, this.participants) ||
          !sameMembership(targets, await this.membership.list())) {
        throw new Error('release preparation failed; manual reconciliation required')
      }
      await inspectWriteFenceRelease(this.control, this.participants, this.membership, generation, epoch)
      await this.control.transition({ type: 'release', epoch, generation })
      return { epoch, generation, acks, phase: 'releasing', prototypeOnly: true }
    } catch (err) {
      this.control.failClosed()
      throw err
    } finally {
      this.running = false
    }
  }

  // Read-only release barrier: every Pod must remain frozen. Never complete
  // the durable fence here; no participant is permitted to resume yet.
  async confirmReleasing (generation, epoch) {
    if (this.running || this.control.status().phase !== 'active') throw new Error('controller not active')
    this.running = true
    try {
      if (typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) {
        throw new TypeError('valid generation and epoch required')
      }
      await inspectWriteFenceComplete(this.control, this.participants, this.membership, generation, epoch)
      const targets = normalizeMembership(this.participants)
      const results = await Promise.allSettled(this.participants.map(node =>
        this.boundedParticipant(() => node.runtime.confirmReleasing(generation, epoch))))
      const acks = results.map(result => result.status === 'fulfilled' ? result.value : null)
      if (!validateReleaseReadyAcks(targets, acks, generation, epoch) ||
          this.control.status().phase !== 'active' ||
          !sameMembership(targets, this.participants) ||
          !sameMembership(targets, await this.membership.list())) {
        throw new Error('distributed release confirmation failed; manual reconciliation required')
      }
      await inspectWriteFenceComplete(this.control, this.participants, this.membership, generation, epoch)
      return { epoch, generation, acks, confirmedOnly: true, prototypeOnly: true }
    } catch (err) {
      this.control.failClosed()
      throw err
    } finally {
      this.running = false
    }
  }

  // Complete requires an authoritative membership barrier that serializes
  // membership changes with the lease-guarded durable transition. A list()
  // implementation (including Kubernetes polling) cannot provide this.
  async completeRelease (generation, epoch) {
    if (this.running || this.control.status().phase !== 'active') throw new Error('controller not active')
    if (typeof this.membership.withStableMembership !== 'function') throw new Error('atomic membership barrier unavailable')
    this.running = true
    try {
      const targets = normalizeMembership(this.participants)
      const confirm = async () => {
        await inspectWriteFenceComplete(this.control, this.participants, this.membership, generation, epoch)
        const results = await Promise.allSettled(this.participants.map(node =>
          this.boundedParticipant(() => node.runtime.confirmReleasing(generation, epoch))))
        const acks = results.map(result => result.status === 'fulfilled' ? result.value : null)
        if (!validateReleaseReadyAcks(targets, acks, generation, epoch) || !sameMembership(targets, this.participants)) {
          throw new Error('complete release readiness mismatch')
        }
        await inspectWriteFenceComplete(this.control, this.participants, this.membership, generation, epoch)
        await this.control.transition({ type: 'complete', generation, epoch, ...(this.membership.atomicCompleteCAS ? { targets } : {}) })
      }
      // PostgreSQL CAS takes its own registry lock in the same transaction.
      // Do not hold a separate lock across the remote ACK collection.
      if (this.membership.atomicCompleteCAS) await confirm()
      else await this.membership.withStableMembership(targets, confirm)
      return { generation, epoch, targets, phase: 'open', prototypeOnly: true }
    } catch (err) {
      this.control.failClosed()
      throw err
    } finally {
      this.running = false
    }
  }

  // Post-complete reconciliation only. Never authorizes or performs complete.
  async resumeOpened (generation, epoch, targets) {
    if (this.running || this.control.status().phase !== 'active') throw new Error('controller not active')
    this.running = true
    try {
      targets = normalizeMembership(targets)
      const checkOpen = async () => {
        const { record } = await this.control.store.read()
        if (record.phase !== 'open' || record.epoch !== epoch || record.generation !== null ||
            !sameMembership(targets, this.participants) || !sameMembership(targets, await this.membership.list()) ||
            this.control.status().phase !== 'active') throw new Error('open epoch or membership mismatch')
      }
      if (typeof generation !== 'string' || !generation || !Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError('valid generation and epoch required')
      await checkOpen()
      const results = await Promise.allSettled(this.participants.map(node =>
        this.boundedParticipant(() => node.runtime.resume(generation, epoch))))
      const acks = results.map(result => result.status === 'fulfilled' ? result.value : null)
      if (!validateResumedAcks(targets, acks, generation, epoch)) {
        const err = new Error('partial resume possible; manual reconciliation required')
        err.resumeAcks = acks
        throw err
      }
      try {
        await checkOpen()
        if (this.membership.atomicCompleteCAS) await this.control.transition({ type: 'finishResume', generation, epoch, acks })
      } catch (err) {
        err.resumeAcks = acks
        throw err
      }
      return { generation, epoch, acks, phase: 'resumed', prototypeOnly: true }
    } catch (err) {
      // Open cannot be rolled back: other Pods may already have committed writes.
      this.control.failClosed()
      throw err
    } finally {
      this.running = false
    }
  }

  async drain (generation) {
    if (this.running || this.control.status().phase !== 'active') throw new Error('controller not active')
    if (typeof generation !== 'string' || !generation) throw new TypeError('generation required')
    this.running = true
    try {
      const { record } = await this.control.store.read()
      if (record.phase !== 'open' || !Number.isSafeInteger(record.epoch + 1)) throw new Error('fence is not open')
      const epoch = record.epoch + 1
      const targets = normalizeMembership(this.participants)
      if (!sameMembership(targets, await this.membership.list())) {
        throw new Error('membership differs before drain')
      }
      // Commit the durable write barrier BEFORE asking participants to drain.
      await this.control.transition({ type: 'begin', epoch, generation })
      return await this.finishDrain(generation, epoch)
    } catch (err) {
      this.control.failClosed()
      throw err
    } finally {
      this.running = false
    }
  }

  async finishDrain (generation, epoch) {
    const { record } = await this.control.store.read()
    if (this.control.status().phase !== 'active' || record.phase !== 'draining' || record.generation !== generation || record.epoch !== epoch) throw new Error('drain recovery state mismatch')
    const targets = normalizeMembership(this.participants)
    if (!sameMembership(targets, await this.membership.list())) throw new Error('membership differs before drain replay')
    const results = await Promise.allSettled(this.participants.map(node => this.drainParticipant(node, generation, epoch)))
    // Participant must report its OWN epoch, generation and boot identity.
    // Never manufacture ACK identity from the controller's expected values.
    const acks = results.map(result => result.status === 'fulfilled' ? result.value : null)
    const stable = sameMembership(targets, this.participants) &&
        sameMembership(targets, await this.membership.list())
    if (!stable || !validateFrozenAcks(targets, acks, generation, epoch)) {
      throw new Error('distributed drain failed; manual reconciliation required')
    }
    await this.control.transition({ type: 'freeze', epoch, generation })
    return { epoch, generation, acks, prototypeOnly: true }
  }
}

exports.WriteFenceDurableController = WriteFenceDurableController
