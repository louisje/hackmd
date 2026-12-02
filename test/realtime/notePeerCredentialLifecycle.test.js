/* eslint-env mocha */
'use strict'

const assert = require('assert').strict
const { createCredentialLifecycle } = require('../../lib/realtime/notePeerCredentialLifecycle')
const HOUR = 3600000
const MINUTE = 60000

describe('Note peer credential lifecycle', () => {
  function fixture (options = {}) {
    let time = 0
    let skew = 0
    const timers = new Map()
    let sequence = 0
    let rotations = 0
    let allowed = true
    const expiresAt = 48 * HOUR
    const lifecycle = createCredentialLifecycle({
      expiresAt,
      enabled: true,
      now: () => time + skew,
      monotonicNow: () => time,
      random: () => 0.5,
      canRotate: () => allowed,
      onRotate: () => { rotations++ },
      schedule: (fn, delay) => { assert.ok(delay > 0 && delay <= MINUTE); const id = ++sequence; timers.set(id, { fn, at: time + delay }); return id },
      cancel: id => { timers.delete(id) },
      ...options
    })
    return {
      lifecycle,
      expiresAt,
      async tick (at) {
        time = at
        const due = [...timers].filter(([, timer]) => timer.at <= time)
        await Promise.all(due.map(([id, timer]) => { if (timers.delete(id)) return timer.fn() }))
      },
      skew (offset) { skew = offset },
      deny () { allowed = false },
      allow () { allowed = true },
      rotations: () => rotations,
      pending: () => timers.size > 0
    }
  }

  it('rotates once at the jittered threshold', async () => {
    const f = fixture()
    f.lifecycle.start()
    await f.tick(23 * HOUR)
    assert.equal(f.rotations(), 0)
    await f.tick(23.5 * HOUR)
    assert.equal(f.rotations(), 1)
    f.lifecycle.start()
    f.tick(f.expiresAt)
    assert.equal(f.rotations(), 1)
  })

  it('defers while the gate is unavailable and retries', async () => {
    const f = fixture()
    f.deny()
    f.lifecycle.start()
    await f.tick(24 * HOUR)
    assert.equal(f.rotations(), 0)
    f.allow()
    await f.tick(24 * HOUR + MINUTE)
    assert.equal(f.rotations(), 1)
  })

  it('requests separate shutdown at the safety deadline even with the gate unavailable', async () => {
    let shutdowns = 0
    const f = fixture({ onDeadline: () => { shutdowns++ } })
    f.deny()
    f.lifecycle.start()
    await f.tick(f.expiresAt - 5 * MINUTE)
    assert.equal(f.rotations(), 0)
    assert.equal(shutdowns, 1)
  })

  it('does not rotate after close during a pending reservation', async () => {
    let finish
    const pending = new Promise(resolve => { finish = resolve })
    const f = fixture({ canRotate: () => pending })
    f.lifecycle.start()
    const check = f.tick(24 * HOUR)
    f.lifecycle.close()
    finish(true)
    await check
    assert.equal(f.rotations(), 0)
    assert.equal(f.pending(), false)
  })

  it('retries after an asynchronous reservation error', async () => {
    let attempts = 0
    let errors = 0
    const f = fixture({ canRotate: async () => { if (++attempts === 1) throw new Error('unavailable'); return true }, onError: () => { errors++ } })
    f.lifecycle.start()
    await f.tick(24 * HOUR)
    assert.equal(errors, 1)
    assert.equal(f.rotations(), 0)
    await f.tick(24 * HOUR + MINUTE)
    assert.equal(f.rotations(), 1)
  })

  it('cancels rotation on runtime close', () => {
    const f = fixture()
    f.lifecycle.start()
    assert.equal(f.pending(), true)
    f.lifecycle.close()
    f.tick(f.expiresAt)
    assert.equal(f.rotations(), 0)
    assert.equal(f.pending(), false)
  })

  it('enforces the safety deadline even with automatic rotation disabled', async () => {
    let shutdowns = 0
    const f = fixture({ enabled: false, onDeadline: () => { shutdowns++ } })
    f.lifecycle.start()
    assert.equal(f.pending(), true)
    await f.tick(f.expiresAt - 5 * MINUTE)
    assert.equal(f.rotations(), 0)
    assert.equal(shutdowns, 1)
  })

  it('fires the safety watchdog while a database attempt never settles', async () => {
    let signal, finish
    let shutdowns = 0
    const pending = new Promise(resolve => { finish = resolve })
    const f = fixture({ canRotate: options => { signal = options.signal; return pending }, onDeadline: () => { shutdowns++ } })
    f.lifecycle.start()
    const check = f.tick(24 * HOUR)
    await f.tick(f.expiresAt - 5 * MINUTE)
    assert.equal(shutdowns, 1)
    assert.equal(signal.aborted, true)
    finish(true)
    await check
    assert.equal(f.rotations(), 0)
    assert.equal(f.pending(), false)
  })

  it('aborts timed out attempts and retries only after settlement', async () => {
    let attempts = 0
    let signal, finish
    const f = fixture({ canRotate: options => {
      attempts++
      signal = options.signal
      return new Promise(resolve => { finish = resolve })
    } })
    f.lifecycle.start()
    const check = f.tick(24 * HOUR)
    await f.tick(24 * HOUR + 10000)
    assert.equal(signal.aborted, true)
    assert.equal(attempts, 1)
    finish(false)
    await check
    const retry = f.tick(24 * HOUR + 10000 + MINUTE)
    assert.equal(attempts, 2)
    finish(true)
    await retry
    assert.equal(f.rotations(), 1)
  })

  it('does not defer the safety deadline after a backward wall clock jump', async () => {
    let shutdowns = 0
    const f = fixture({ enabled: false, onDeadline: () => { shutdowns++ } })
    f.lifecycle.start()
    f.skew(-2 * HOUR)
    await f.tick(f.expiresAt - 5 * MINUTE)
    assert.equal(shutdowns, 1)
    assert.equal(f.pending(), false)
  })

  it('retires on a forward wall clock jump beyond the safety deadline', async () => {
    let shutdowns = 0
    const f = fixture({ enabled: false, onDeadline: () => { shutdowns++ } })
    f.lifecycle.start()
    f.skew(48 * HOUR)
    await f.tick(MINUTE)
    assert.equal(shutdowns, 1)
    assert.equal(f.pending(), false)
  })

  it('preserves elapsed time after a forward correction is reversed', async () => {
    let shutdowns = 0
    const f = fixture({ enabled: false, onDeadline: () => { shutdowns++ } })
    f.lifecycle.start()
    f.skew(2 * HOUR)
    await f.tick(MINUTE)
    f.skew(-2 * HOUR)
    await f.tick(f.expiresAt - 2 * HOUR - 5 * MINUTE)
    assert.equal(shutdowns, 1)
  })

  it('rejects insufficient lifetime before registration', () => {
    assert.throws(() => fixture({ expiresAt: HOUR }), /insufficient/)
    assert.throws(() => fixture({ expiresAt: NaN }), /invalid/)
  })
})
