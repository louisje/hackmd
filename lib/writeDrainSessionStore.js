'use strict'

const { currentSessionRequestPermit } = require('./writeDrainSessionRequest')

/** Track Session DB writes, including GET-triggered saves and cleanup. */
function instrumentSessionStore (store, gate) {
  for (const method of ['set', 'touch', 'destroy', 'clearExpiredSessions']) {
    if (typeof store[method] !== 'function') continue
    const original = store[method]
    store[method] = function (...args) {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null
      const permit = currentSessionRequestPermit()
      const permitted = permit && permit.gate === gate && permit.active
      if (gate.status().phase !== 'resumed' && !permitted) {
        // The store's expiration timer calls this without a callback and
        // ignores its return value. Skip cleanup rather than reject unobserved.
        if (method === 'clearExpiredSessions') {
          if (callback) process.nextTick(() => callback(null))
          return Promise.resolve()
        }
        const err = new Error('session write rejected: drain active')
        if (callback) {
          process.nextTick(() => callback(err))
          return
        }
        return Promise.reject(err)
      }
      // Callback-based stores may return undefined long before their database
      // write completes. Track callback completion, not the return value.
      const invoke = () => {
        if (!callback) return original.apply(this, args)
        return new Promise((resolve, reject) => {
          let settled = false
          const done = (...result) => {
            if (settled) return
            settled = true
            try {
              const [err, ...values] = result
              callback(err, ...values)
            } catch (err) {
              reject(err)
              return
            }
            if (result[0]) reject(result[0])
            else resolve(result[1])
          }
          try {
            const returned = original.apply(this, [...args, done])
            // A rejected returned promise must not leave an admitted write
            // stuck forever if the underlying store never calls back.
            if (returned && typeof returned.then === 'function') {
              returned.catch(err => done(err))
            }
          } catch (err) {
            done(err)
          }
        })
      }
      let pending
      try {
        pending = permitted
          ? gate.runWithPermit(permit, invoke)
          : gate.run(invoke)
      } catch (err) {
        if (callback) process.nextTick(() => callback(err))
        else return Promise.reject(err)
        return
      }
      if (callback) pending.catch(() => {})
      return pending
    }
  }
  return store
}

exports.instrumentSessionStore = instrumentSessionStore
