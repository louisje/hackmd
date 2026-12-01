/* eslint-env mocha */
'use strict'

const assert = require('assert').strict
const { createCredentialLifecycle } = require('../../lib/realtime/notePeerCredentialLifecycle')
const HOUR = 3600000
const MINUTE = 60000

describe('Note peer credential lifecycle', () => {
  function fixture (options = {}) {
    let time = 0
    let next
    let rotations = 0
    let allowed = true
    const expiresAt = 48 * HOUR
    const lifecycle = createCredentialLifecycle({
      expiresAt,
      enabled: true,
      now: () => time,
      random: () => 0.5,
      canRotate: () => allowed,
      onRotate: () => { rotations++ },
      schedule: (fn, delay) => { assert.ok(delay > 0 && delay <= MINUTE); next = fn; return 1 },
      cancel: () => { next = undefined },
      ...options
    })
    return {
      lifecycle,
      expiresAt,
      async tick (at) { time = at; const fn = next; next = undefined; if (fn) await fn() },
      deny () { allowed = false },
      allow () { allowed = true },
      rotations: () => rotations,
      pending: () => !!next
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

  it('does not schedule opt-out or static credentials', () => {
    const f = fixture({ enabled: false })
    f.lifecycle.start()
    assert.equal(f.pending(), false)
    assert.equal(f.rotations(), 0)
  })

  it('rejects insufficient lifetime before registration', () => {
    assert.throws(() => fixture({ expiresAt: HOUR }), /insufficient/)
    assert.throws(() => fixture({ expiresAt: NaN }), /invalid/)
  })
})
