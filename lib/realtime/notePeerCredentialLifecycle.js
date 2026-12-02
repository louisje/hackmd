/* global AbortController */
'use strict'

const HOUR = 3600000
const MINUTE = 60000

// The safety watchdog is independent of the asynchronous rotation attempt.
function createCredentialLifecycle ({ expiresAt, enabled, canRotate, onRotate, onDeadline = onRotate, onError = () => {}, now = Date.now, random = Math.random, schedule = setTimeout, cancel = clearTimeout, attemptMs = 10000 }) {
  if (!Number.isFinite(expiresAt)) throw new Error('invalid peer certificate expiry')
  if (!Number.isSafeInteger(attemptMs) || attemptMs <= 0) throw new Error('invalid rotation attempt timeout')
  const rotationAt = expiresAt - 24 * HOUR - Math.floor(random() * HOUR)
  const deadline = expiresAt - 5 * MINUTE
  if (deadline <= now()) throw new Error('peer certificate safety deadline reached')
  if (enabled && rotationAt <= now()) throw new Error('insufficient peer certificate lifetime for rotation')
  let timer, watchdog, attemptTimer, controller
  let stopped = false
  let started = false
  function arm (fn, delay) {
    const handle = schedule(fn, Math.max(1, Math.min(MINUTE, delay)))
    if (handle && handle.unref) handle.unref()
    return handle
  }
  function stop () {
    stopped = true
    for (const handle of [timer, watchdog, attemptTimer]) if (handle !== undefined) cancel(handle)
    if (controller) controller.abort()
  }
  function safety () {
    if (stopped) return
    if (now() >= deadline) {
      stop()
      onDeadline()
    } else watchdog = arm(safety, deadline - now())
  }
  async function check () {
    if (stopped) return
    if (now() >= deadline) return safety()
    if (now() >= rotationAt) {
      controller = new AbortController()
      const signal = controller.signal
      const attemptDeadline = Math.min(deadline, now() + attemptMs)
      let reserved = false
      attemptTimer = arm(() => controller.abort(), attemptDeadline - now())
      try {
        reserved = await canRotate({ signal, deadline: attemptDeadline })
      } catch (err) {
        if (!stopped && !signal.aborted) onError(err)
      } finally {
        cancel(attemptTimer)
        attemptTimer = undefined
        controller = undefined
      }
      if (stopped) return
      if (now() >= deadline) return safety()
      // A late successful commit still belongs to this boot. Retire rather
      // than abandon it or allow another attempt to clear its reservation.
      if (reserved) {
        stop()
        onRotate()
        return
      }
    }
    timer = arm(check, now() < rotationAt ? rotationAt - now() : MINUTE)
  }
  return {
    start () {
      if (started || stopped) return
      started = true
      safety()
      if (enabled && !stopped) check()
    },
    close: stop
  }
}

exports.createCredentialLifecycle = createCredentialLifecycle
