'use strict'

// Controller ownership only. A lease does not authorize Pod writes and an
// expired lease must NEVER reopen a frozen/draining write fence.
class WriteFenceLease {
  constructor (adapter) {
    if (!adapter || typeof adapter.acquire !== 'function' ||
        typeof adapter.renew !== 'function' || typeof adapter.release !== 'function') {
      throw new TypeError('lease adapter required')
    }
    this.adapter = adapter
  }

  async acquire (owner, ttlMs) {
    if (typeof owner !== 'string' || !owner || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new TypeError('valid owner and positive ttlMs required')
    }
    const token = await this.adapter.acquire(owner, ttlMs)
    if (!Number.isSafeInteger(token) || token <= 0) throw new Error('lease unavailable')
    return token
  }

  async renew (owner, token, ttlMs) {
    this.validate(owner, token)
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new TypeError('invalid ttlMs')
    if (!await this.adapter.renew(owner, token, ttlMs)) throw new Error('lease lost')
  }

  async release (owner, token) {
    this.validate(owner, token)
    if (!await this.adapter.release(owner, token)) throw new Error('lease lost')
  }

  validate (owner, token) {
    if (typeof owner !== 'string' || !owner || !Number.isSafeInteger(token) || token <= 0) {
      throw new TypeError('invalid lease identity')
    }
  }
}

exports.WriteFenceLease = WriteFenceLease
