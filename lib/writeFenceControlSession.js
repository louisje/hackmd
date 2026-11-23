'use strict'

// Durable controller transition coordinator. No Pod drain/resume is performed
// here; this is a fail-closed state machine for the control plane only.
class WriteFenceControlSession {
  constructor (leaseSession, store, heartbeat) {
    if (!leaseSession || typeof leaseSession.transition !== 'function' || typeof leaseSession.block !== 'function' ||
        !store || typeof store.read !== 'function' || !heartbeat || typeof heartbeat.start !== 'function' || typeof heartbeat.stop !== 'function') {
      throw new TypeError('lease session, durable store and heartbeat required')
    }
    this.leaseSession = leaseSession
    this.store = store
    this.heartbeat = heartbeat
    this.phase = 'idle'
    this.busy = false
  }

  status () {
    return { phase: this.phase, lease: this.leaseSession.status() }
  }

  async start () {
    if (this.phase !== 'idle') throw new Error('control session not idle')
    this.phase = 'starting'
    try {
      await this.leaseSession.acquire()
      if (this.phase !== 'starting') throw new Error('control session interrupted')
      this.heartbeat.start()
      // Never assume a newly acquired lease implies an open fence.
      const { record } = await this.store.read()
      if (this.phase !== 'starting') throw new Error('control session interrupted')
      this.phase = 'active'
      return record
    } catch (err) {
      this.failClosed()
      throw err
    }
  }

  async transition (action) {
    if (this.phase !== 'active' || this.busy) throw new Error('control session not active')
    this.busy = true
    try {
      const result = await this.leaseSession.transition(this.store, action)
      if (this.phase !== 'active') throw new Error('control session interrupted')
      return result
    } catch (err) {
      this.failClosed()
      throw err
    } finally {
      this.busy = false
    }
  }

  // Called by heartbeat.onLost or shutdown; never changes persistent fence.
  failClosed () {
    this.phase = 'lost'
    this.heartbeat.stop()
    this.leaseSession.block()
  }

  async close () {
    if (this.phase !== 'active' || this.busy) throw new Error('control session not active')
    this.phase = 'closing'
    this.heartbeat.stop()
    try {
      await this.leaseSession.release()
      if (this.phase !== 'closing') throw new Error('control session interrupted')
      this.phase = 'closed'
    } catch (err) {
      this.failClosed()
      throw err
    }
  }
}

exports.WriteFenceControlSession = WriteFenceControlSession
