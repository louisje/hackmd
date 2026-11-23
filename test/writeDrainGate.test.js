/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteDrainGate } = require('../lib/writeDrainGate')

describe('WriteDrainGate', () => {
  it('keeps unresolved incidents across begin and resume until verified reconciliation', () => {
    const gate = new WriteDrainGate()
    gate.markUnresolved('disconnect:note1')
    gate.begin('g1')
    assert.deepStrictEqual(gate.status().unresolvedErrors, ['disconnect:note1'])
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    assert.strictEqual(gate.resolveUnresolved('disconnect:note1'), true)
    gate.freeze('g1')
    gate.resume('g1')
    gate.markUnresolved('upload:unknown')
    gate.begin('g2')
    assert.throws(() => gate.freeze('g2'), /not safely drained/)
    assert.strictEqual(gate.status().unresolvedErrors[0], 'upload:unknown')
  })

  it('times out waiting for unresolved writes without releasing their accounting', async () => {
    const gate = new WriteDrainGate()
    let finish
    const write = gate.run(() => new Promise(resolve => { finish = resolve }))
    gate.begin('timeout')
    await assert.rejects(gate.waitForIdle(10), /timed out/)
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.strictEqual(gate.status().persistenceErrors, 1)
    finish()
    await write
    assert.throws(() => gate.freeze('timeout'), /not safely drained/)
  })
  it('rejects new writes while waiting for admitted writes', async () => {
    const gate = new WriteDrainGate()
    let finish
    const work = gate.run(() => new Promise(resolve => { finish = resolve }))
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    await assert.rejects(gate.run(async () => {}), /drain active/)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    let idle = false
    const waiting = gate.waitForIdle().then(() => { idle = true })
    await Promise.resolve()
    assert.strictEqual(idle, false)
    finish('saved')
    assert.strictEqual(await work, 'saved')
    await waiting
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
    assert.strictEqual(gate.resume('g1').acceptingWrites, true)
  })

  it('fails closed after persistence errors', async () => {
    const gate = new WriteDrainGate()
    await assert.rejects(gate.run(() => Promise.reject(new Error('db failed'))), /db failed/)
    gate.begin('g2')
    // An error before drain is not proof of an in-flight failure during drain.
    assert.strictEqual(gate.freeze('g2').phase, 'frozen')
    gate.resume('g2')
    let finish
    const work = gate.run(() => new Promise((resolve, reject) => { finish = reject }))
    gate.begin('g3')
    finish(new Error('db failed'))
    await assert.rejects(work, /db failed/)
    assert.throws(() => gate.freeze('g3'), /not safely drained/)
  })

  it('gates synchronous OT mutations without leaking accounting', () => {
    const gate = new WriteDrainGate()
    assert.strictEqual(gate.runSync(() => 42), 42)
    assert.strictEqual(gate.status().activeWrites, 0)
    assert.throws(() => gate.runSync(() => { throw new Error('bad mutation') }), /bad mutation/)
    assert.strictEqual(gate.status().persistenceErrors, 1)
    gate.begin('g1')
    assert.throws(() => gate.runSync(() => 42), /drain active/)
  })

  it('rejects deferred tracking outside a synchronous admitted parent', () => {
    const gate = new WriteDrainGate()
    assert.throws(() => gate.trackAdmitted(Promise.resolve()), /requires admitted parent/)
    gate.begin('g1')
    assert.throws(() => gate.trackAdmitted(Promise.resolve()), /requires admitted parent/)
    assert.strictEqual(gate.status().activeWrites, 0)
  })

  it('tracks deferred work spawned by an admitted mutation', async () => {
    const gate = new WriteDrainGate()
    let finish
    let deferred
    gate.runSync(() => {
      deferred = gate.trackAdmitted(new Promise(resolve => { finish = resolve }))
    })
    gate.begin('g1')
    assert.strictEqual(gate.status().activeWrites, 1)
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
    finish()
    await deferred
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('records failure in deferred work before freeze', async () => {
    const gate = new WriteDrainGate()
    let fail
    let deferred
    gate.runSync(() => {
      deferred = gate.trackAdmitted(new Promise((resolve, reject) => { fail = reject }))
    })
    gate.begin('g1')
    fail(new Error('author write failed'))
    await assert.rejects(deferred, /author write failed/)
    await gate.waitForIdle()
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })

  it('atomically admits detached writes and refuses them after draining begins', async () => {
    const gate = new WriteDrainGate()
    let finish
    let started = 0
    assert.strictEqual(gate.admitDetached(() => {
      started++
      return new Promise(resolve => { finish = resolve })
    }), true)
    gate.begin('g1')
    assert.strictEqual(gate.admitDetached(() => { started++ }), false)
    assert.strictEqual(started, 1)
    assert.strictEqual(gate.status().activeWrites, 1)
    finish()
    await gate.waitForIdle()
    assert.strictEqual(gate.freeze('g1').phase, 'frozen')
  })

  it('records rejected detached writes before freezing', async () => {
    const gate = new WriteDrainGate()
    let fail
    gate.admitDetached(() => new Promise((resolve, reject) => { fail = reject }))
    gate.begin('g1')
    fail(new Error('history failed'))
    await gate.waitForIdle()
    assert.throws(() => gate.freeze('g1'), /not safely drained/)
  })

  it('validates generation and does not admit work during frozen phase', async () => {
    const gate = new WriteDrainGate()
    assert.throws(() => gate.begin(''), /generation required/)
    gate.begin('g1')
    assert.throws(() => gate.freeze('wrong'), /invalid freeze/)
    gate.freeze('g1')
    await assert.rejects(gate.run(() => {}), /drain active/)
    assert.throws(() => gate.resume('wrong'), /invalid resume/)
  })
})
