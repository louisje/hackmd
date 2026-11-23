'use strict'

const { AsyncLocalStorage } = require('async_hooks')
const requestScope = new AsyncLocalStorage()

function createSessionRequestDrainMiddleware (gate) {
  return function sessionRequestDrain (req, res, next) {
    // Before express-session: cover late Session saves from existing requests.
    if (gate.status().phase !== 'resumed') {
      res.set('Retry-After', '5')
      return res.status(503).end('Write drain in progress')
    }
    const permit = { gate, active: true }
    let release
    const completed = new Promise(resolve => { release = resolve })
    const tracked = gate.run(() => completed)
    const finish = () => {
      if (!permit.active) return
      permit.active = false
      release()
    }
    res.once('finish', finish)
    res.once('close', finish)
    tracked.catch(() => {})
    requestScope.run(permit, next)
  }
}

exports.createSessionRequestDrainMiddleware = createSessionRequestDrainMiddleware
exports.currentSessionRequestPermit = () => requestScope.getStore()
