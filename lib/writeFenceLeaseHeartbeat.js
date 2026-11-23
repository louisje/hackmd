'use strict'

// Opt-in renewal supervisor. Timer failures fail closed; no automatic
// reacquisition and no automatic fence reopening on expiry.
class WriteFenceLeaseHeartbeat {
  constructor (session, intervalMs, onLost) {
    if (!session || typeof session.renew !== 'function' || typeof session.block !== 'function') {
      throw new TypeError('lease session required')
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= session.ttlMs) {
      throw new TypeError('heartbeat interval must be less than TTL')
    }
    if (typeof onLost !== 'function') throw new TypeError('onLost callback required')
    this.session = session
    this.intervalMs = intervalMs
    this.onLost = onLost
    this.timer = null
    this.running = false
  }

  start () {
    if (this.timer || this.running || this.session.status().phase !== 'active') throw new Error('heartbeat cannot start')
    this.timer = setInterval(() => { this.tick().catch(() => {}) }, this.intervalMs)
  }

  async tick () {
    if (this.running || !this.timer) return
    this.running = true
    try {
      await this.session.renew()
    } catch (err) {
      this.stop()
      this.session.block()
      try { this.onLost(err) } catch (_) {}
    } finally {
      this.running = false
    }
  }

  stop () {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

exports.WriteFenceLeaseHeartbeat = WriteFenceLeaseHeartbeat
