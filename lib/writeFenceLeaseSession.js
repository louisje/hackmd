'use strict'

// Controller-side lifecycle. Heartbeats must be driven by a supervisor;
// this session never assumes a successful renewal before the DB confirms it.
class WriteFenceLeaseSession {
  constructor (lease, owner, ttlMs) {
    if (!lease || typeof lease.acquire !== 'function' || typeof lease.renew !== 'function' || typeof lease.release !== 'function') {
      throw new TypeError('lease required')
    }
    if (typeof owner !== 'string' || !owner || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new TypeError('valid owner and ttlMs required')
    }
    this.lease = lease
    this.owner = owner
    this.ttlMs = ttlMs
    this.token = null
    this.phase = 'idle'
    this.pending = null
    this.transitioning = false
  }

  status () {
    return { phase: this.phase, owner: this.owner, token: this.token }
  }

  async acquire () {
    if (this.phase !== 'idle') throw new Error('lease session not idle')
    this.phase = 'acquiring'
    const pending = this.lease.acquire(this.owner, this.ttlMs)
    this.pending = pending
    try {
      const token = await pending
      if (this.phase !== 'acquiring') throw new Error('lease session interrupted')
      this.token = token
      this.phase = 'active'
      return token
    } catch (err) {
      this.phase = 'lost'
      this.token = null
      throw err
    } finally {
      this.pending = null
    }
  }

  async renew () {
    if (this.phase !== 'active' || this.pending) throw new Error('lease not active or renewal pending')
    const token = this.token
    this.phase = 'renewing'
    const pending = this.lease.renew(this.owner, token, this.ttlMs)
    this.pending = pending
    try {
      await pending
      if (this.phase !== 'renewing') throw new Error('lease session interrupted')
      this.phase = 'active'
    } catch (err) {
      this.phase = 'lost'
      this.token = null
      throw err
    } finally {
      this.pending = null
    }
  }

  async transition (store, action) {
    if (this.phase !== 'active' || this.pending || this.transitioning) throw new Error('controller lease not active')
    if (!store || typeof store.transitionWithLease !== 'function') throw new TypeError('guarded store required')
    this.transitioning = true
    // The DB CAS rechecks expiry and token atomically; this local state is
    // only a fail-closed precondition, not the source of authorization.
    try {
      const result = await store.transitionWithLease(action, this.owner, this.token)
      // A concurrent heartbeat may still be awaiting its DB result.
      // Do not report success until that renewal is confirmed.
      if (this.phase === 'renewing' && this.pending) await this.pending
      if (this.phase !== 'active') throw new Error('lease session interrupted')
      return result
    } catch (err) {
      // CAS conflict could be an ordinary revision race, but the controller
      // must stop until it has revalidated ownership and state.
      this.phase = 'lost'
      this.token = null
      throw err
    } finally {
      this.transitioning = false
    }
  }

  async release () {
    if (this.phase !== 'active' || this.pending || this.transitioning) throw new Error('controller lease not active')
    this.phase = 'releasing'
    const token = this.token
    try {
      await this.lease.release(this.owner, token)
      this.phase = 'released'
      this.token = null
    } catch (err) {
      this.phase = 'lost'
      this.token = null
      throw err
    }
  }

  // A supervisor can block all future transitions immediately on shutdown.
  block () {
    this.phase = 'lost'
    this.token = null
  }
}

exports.WriteFenceLeaseSession = WriteFenceLeaseSession
