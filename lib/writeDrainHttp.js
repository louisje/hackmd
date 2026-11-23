'use strict'

/**
 * Account for mutating HTTP requests until the response is finished or closed.
 * This covers request-scoped writes only; detached jobs need separate tracking.
 */
function createWriteDrainHttpMiddleware (gate) {
  return function writeDrainHttpMiddleware (req, res, next) {
    // Authentication callbacks may create/update User records even on GET.
    const authCallback = req.method === 'GET' && /^\/auth\/[^/]+\/callback(?:\/|$)/.test(req.path || req.url || '')
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !authCallback) return next()
    if (gate.status().phase !== 'resumed') {
      res.set('Retry-After', '5')
      return res.status(503).json({ status: 'error', message: 'Write drain in progress' })
    }

    let finish
    let abort
    const completed = new Promise((resolve, reject) => { finish = resolve; abort = reject })
    // Admission is synchronous up to the first await in run(). This ensures
    // begin() cannot race past a request accepted by this middleware.
    const tracked = gate.run(() => completed)
    let ended = false
    const end = (aborted) => {
      if (ended) return
      ended = true
      if (aborted) abort(new Error('HTTP write response closed before finish'))
      else finish()
    }
    res.once('finish', () => end(false))
    res.once('close', () => end(true))
    // run() rejection is handled even if a future gate implementation changes.
    tracked.catch(() => {})
    next()
  }
}

exports.createWriteDrainHttpMiddleware = createWriteDrainHttpMiddleware
