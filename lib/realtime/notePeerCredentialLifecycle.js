'use strict'

const HOUR = 3600000
const MINUTE = 60000

// Rotation is opt-in until distributed coordination is available.
function createCredentialLifecycle ({ expiresAt, enabled, canRotate, onRotate, onDeadline = onRotate, onError = () => {}, now = Date.now, random = Math.random, schedule = setTimeout, cancel = clearTimeout }) {
  if (!Number.isFinite(expiresAt)) throw new Error('invalid peer certificate expiry')
  const rotationAt = expiresAt - 24 * HOUR - Math.floor(random() * HOUR)
  const deadline = expiresAt - 5 * MINUTE
  if (enabled && rotationAt <= now()) throw new Error('insufficient peer certificate lifetime for rotation')
  let timer
  let stopped = false
  let started = false
  async function check () {
    if (stopped) return
    let time = now()
    if (time >= rotationAt && time < deadline) {
      let reserved = false
      try { reserved = await canRotate() } catch (err) { onError(err) }
      if (stopped) return
      if (reserved) {
        stopped = true
        onRotate()
        return
      }
      time = now()
    }
    if (time >= deadline) {
      stopped = true
      onDeadline()
      return
    }
    timer = schedule(check, Math.max(1, Math.min(MINUTE, time < rotationAt ? rotationAt - time : MINUTE)))
    if (timer && timer.unref) timer.unref()
  }
  return {
    start () {
      if (!enabled || started || stopped) return
      started = true
      check()
    },
    close () {
      stopped = true
      if (timer !== undefined) cancel(timer)
    }
  }
}

exports.createCredentialLifecycle = createCredentialLifecycle
