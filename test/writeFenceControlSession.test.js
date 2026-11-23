/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFenceControlSession } = require('../lib/writeFenceControlSession')

function fixture (read = async () => ({ record: { phase: 'frozen', epoch: 3, generation: 'g3' } })) {
  const events = []
  const lease = {
    status: () => ({ phase: 'active' }),
    acquire: async () => { events.push('acquire') },
    transition: async (store, action) => { events.push('transition'); return action },
    release: async () => { events.push('release') },
    block: () => { events.push('block') }
  }
  const heartbeat = {
    start: () => { events.push('start-heartbeat') },
    stop: () => { events.push('stop-heartbeat') }
  }
  const control = new WriteFenceControlSession(lease, { read }, heartbeat)
  return { control, lease, heartbeat, events }
}

describe('durable fence controller fail-closed session', () => {
  it('reads persisted frozen state after lease acquisition without reopening writers', async () => {
    const { control, events } = fixture()
    const state = await control.start()
    assert.strictEqual(state.phase, 'frozen')
    assert.deepStrictEqual(events, ['acquire', 'start-heartbeat'])
    await control.transition({ type: 'release', epoch: 3, generation: 'g3' })
    await control.close()
    assert.strictEqual(control.status().phase, 'closed')
    assert.ok(events.includes('release'))
  })

  it('blocks on failed durable read and does not release or reopen fence', async () => {
    const { control, events } = fixture(async () => { throw new Error('db offline') })
    await assert.rejects(control.start(), /db offline/)
    assert.strictEqual(control.status().phase, 'lost')
    assert.ok(events.includes('block'))
    assert.ok(!events.includes('release'))
  })

  it('blocks on guarded transition failure', async () => {
    const { control, lease, events } = fixture()
    await control.start()
    lease.transition = async () => { throw new Error('lease expired') }
    await assert.rejects(control.transition({ type: 'freeze' }), /lease expired/)
    assert.strictEqual(control.status().phase, 'lost')
    assert.ok(events.includes('stop-heartbeat'))
  })

  it('does not reactivate after heartbeat loss during startup read', async () => {
    let finish
    const { control } = fixture(() => new Promise(resolve => { finish = resolve }))
    const pending = control.start()
    await new Promise(resolve => setImmediate(resolve))
    control.failClosed()
    finish({ record: { phase: 'open', epoch: 0, generation: null } })
    await assert.rejects(pending, /interrupted/)
    assert.strictEqual(control.status().phase, 'lost')
  })

  it('does not mark closed after interrupted lease release', async () => {
    const { control, lease } = fixture()
    await control.start()
    let finish
    lease.release = () => new Promise(resolve => { finish = resolve })
    const pending = control.close()
    control.failClosed()
    finish()
    await assert.rejects(pending, /interrupted/)
    assert.strictEqual(control.status().phase, 'lost')
  })

  it('blocks a late transition result after heartbeat loss', async () => {
    const { control, lease } = fixture()
    await control.start()
    let finish
    lease.transition = () => new Promise(resolve => { finish = resolve })
    const pending = control.transition({ type: 'freeze' })
    control.failClosed()
    finish({ phase: 'frozen' })
    await assert.rejects(pending, /interrupted/)
    assert.strictEqual(control.status().phase, 'lost')
  })
})
