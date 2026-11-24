'use strict'

const { Op } = require('sequelize')

// Opt-in replacement for connect-session-sequelize's mutation methods.
// All SQL must use the transaction held by the durable epoch writer.
// Install before instrumentSessionStore(); do not use on a live store until
// the entire writer startup/lease lifecycle is wired and verified.
function instrumentSessionEpochFence (store, writer, { startCleanup = true } = {}) {
  if (!store || !store.sessionModel || typeof store.expiration !== 'function' ||
      !writer || typeof writer.run !== 'function') {
    throw new TypeError('session model and durable writer runtime required')
  }
  const model = store.sessionModel

  function wrap (operation) {
    return function (...args) {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null
      // Normalize synchronous admission errors for callback-based callers.
      const pending = Promise.resolve().then(() => writer.run(transaction => operation(transaction, ...args)))
      if (callback) {
        // Keep callback exceptions out of an unobserved derived Promise.
        pending.then(result => callback(null, result), err => callback(err)).catch(() => {})
      }
      return pending
    }
  }

  store.set = wrap(async (transaction, sid, data) => {
    const defaults = { data: JSON.stringify(data), expires: store.expiration(data) }
    if (store.options.extendDefaultFields) {
      Object.assign(defaults, store.options.extendDefaultFields({ ...defaults }, data))
    }
    await model.findOrCreate({ where: { sid }, defaults, transaction })
    // Serialize concurrent updates to an existing sid. The row returned by
    // findOrCreate may be stale by the time a competing writer commits.
    const session = await model.findOne({
      where: { sid }, transaction, lock: transaction.LOCK.UPDATE
    })
    if (!session) throw new Error('session disappeared during set')
    const changed = {}
    for (const key of Object.keys(defaults)) {
      const before = session.get(key)
      const after = defaults[key]
      if (before instanceof Date && after instanceof Date ? before.getTime() !== after.getTime() : before !== after) {
        changed[key] = after
      }
    }
    if (Object.keys(changed).length) await session.update(changed, { transaction })
    return session
  })

  store.touch = wrap(async (transaction, sid, data) => {
    if (store.options.disableTouch) return
    return model.update({ expires: store.expiration(data) }, { where: { sid }, transaction })
  })

  store.destroy = wrap(async (transaction, sid) => {
    return model.destroy({ where: { sid }, transaction })
  })

  store.clearExpiredSessions = wrap(async transaction => {
    return model.destroy({ where: { expires: { [Op.lt]: new Date() } }, transaction })
  })

  // The upstream interval ignores the returned Promise. Replace it so a
  // durable fence rejection cannot become an unhandled rejection or a silent
  // recurring cleanup failure. Stop future attempts and retain the error.
  if (typeof store.stopExpiringSessions === 'function' &&
      typeof store.startExpiringSessions === 'function') {
    store.stopExpiringSessions()
    store.startExpiringSessions = function () {
      this.stopExpiringSessions()
      if (!(this.options.checkExpirationInterval > 0)) return
      let cleaning = false
      this._expirationInterval = setInterval(() => {
        if (cleaning) return
        cleaning = true
        Promise.resolve().then(() => this.clearExpiredSessions()).catch(err => {
          this.lastExpiryCleanupError = err
          this.stopExpiringSessions()
          if (typeof this.options.onExpiryCleanupError === 'function') {
            try { this.options.onExpiryCleanupError(err) } catch (_) {}
          }
        }).finally(() => { cleaning = false })
      }, this.options.checkExpirationInterval)
      this._expirationInterval.unref()
    }
    if (startCleanup) store.startExpiringSessions()
  }
  return store
}

exports.instrumentSessionEpochFence = instrumentSessionEpochFence
