'use strict'

const { validateFrozenAcks } = require('./writeFenceAck')
const { normalizeMembership, sameMembership } = require('./writeFenceMembership')
const { inspectWriteFenceRecovery } = require('./writeFenceRecoveryGuard')
const { inspectWriteFenceRelease } = require('./writeFenceReleaseGuard')
const { validatePreparedAcks } = require('./writeFencePreparedAck')
const { validateReleaseReadyAcks } = require('./writeFenceReleaseReadyAck')
const { inspectWriteFenceComplete } = require('./writeFenceCompleteGuard')

// Control-plane prototype: requires a durable lease-backed control session.
// Participants are injected; never exposed as a production HTTP endpoint.
class WriteFenceDurableController {
  constructor (control, participants, membership, participantTimeoutMs = 60000) {
    if (!control || typeof control.start !== 'function' || typeof control.transition !== 'function' ||
        typeof control.failClosed !== 'function' || !Array.isArray(participants) || !participants.length ||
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
    } catch (err) {
      // Never reopen or silently reset a draining/frozen fence on failure.
      this.control.failClosed()
      throw err
    } finally {
      this.running = false
    }
  }
}

exports.WriteFenceDurableController = WriteFenceDurableController
