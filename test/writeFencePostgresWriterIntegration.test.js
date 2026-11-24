/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { WriteFencePostgresWriter } = require('../lib/writeFencePostgresWriter')

const url = process.env.HACKMD_TEST_POSTGRES_URL

;(url ? describe : describe.skip)('PostgreSQL writer fence locking integration', () => {
  let admin
  let writerDb
  let controllerDb
  let schema

  before(async () => {
    admin = new Sequelize(url, { logging: false })
    schema = 'fence_writer_' + process.pid
    await admin.query('CREATE SCHEMA "' + schema + '"')
    await admin.query('CREATE TABLE "' + schema + '".hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await admin.query('INSERT INTO "' + schema + '".hackmd_write_fence VALUES (1, 1, 0, \'open\', NULL)')
    const opts = { logging: false, pool: { max: 2 }, dialectOptions: { options: '-c search_path=' + schema } }
    writerDb = new Sequelize(url, opts)
    controllerDb = new Sequelize(url, opts)
  })

  after(async () => {
    if (writerDb) await writerDb.close()
    if (controllerDb) await controllerDb.close()
    if (admin) {
      if (schema) await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
      await admin.close()
    }
  })

  it('makes controller begin wait for admitted transaction and rejects later writers', async () => {
    const writer = new WriteFencePostgresWriter(writerDb)
    let releaseWrite
    let signalEntered
    const entered = new Promise(resolve => { signalEntered = resolve })
    const wait = new Promise(resolve => { releaseWrite = resolve })
    const write = writer.run(0, async tx => {
      await writerDb.query('SELECT 1', { transaction: tx })
      signalEntered()
      await wait
    })
    await entered
    let beginFinished = false
    const begin = controllerDb.query(
      `UPDATE hackmd_write_fence SET phase = 'draining', epoch = 1, generation = 'g1', revision = revision + 1 WHERE id = 1`
    ).then(() => { beginFinished = true })
    try {
      // Verify the UPDATE is blocked on the writer transaction via pg_stat_activity,
      // not a timer-based assumption about scheduling.
      let blocked = false
      for (let attempt = 0; attempt < 50; attempt++) {
        const [rows] = await admin.query(`SELECT wait_event_type FROM pg_stat_activity
          WHERE query LIKE 'UPDATE hackmd_write_fence SET phase%' AND state = 'active'`)
        if (rows.some(row => row.wait_event_type === 'Lock')) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.strictEqual(blocked, true, 'controller UPDATE should wait for writer lock')
      assert.strictEqual(beginFinished, false)
    } finally {
      releaseWrite()
      await write
      await begin
    }
    assert.strictEqual(beginFinished, true)
    await assert.rejects(writer.run(0, async () => { throw new Error('unexpected write') }), /fence closed or epoch changed/)
    const [rows] = await controllerDb.query('SELECT epoch, phase FROM hackmd_write_fence WHERE id = 1')
    assert.strictEqual(rows[0].phase, 'draining')
    assert.strictEqual(Number(rows[0].epoch), 1)
  })

  it('limits drain persistence to exact generation, epoch and live boot, and serializes freeze', async () => {
    await controllerDb.query("CREATE TABLE hackmd_write_fence_members (pod_uid text PRIMARY KEY, boot_id text NOT NULL); INSERT INTO hackmd_write_fence_members VALUES ('pod','boot')")
    const writer = new WriteFencePostgresWriter(writerDb, { podUID: 'pod', processBootID: 'boot' })
    const verify = (epoch, generation, instance = writer) => writerDb.transaction(tx => instance.verifyDrainTransaction(epoch, generation, tx))
    await verify(1, 'g1')
    await assert.rejects(verify(0, 'g1'), /fence closed/)
    await assert.rejects(verify(1, 'wrong'), /fence closed/)
    await assert.rejects(verify(1, 'g1', new WriteFencePostgresWriter(writerDb, { podUID: 'pod', processBootID: 'old' })), /membership revoked/)
    await assert.rejects(writer.run(1, () => assert.fail('ordinary writer admitted')), /fence closed/)
    let release, entered
    const wait = new Promise(resolve => { release = resolve })
    const ready = new Promise(resolve => { entered = resolve })
    const write = writerDb.transaction(async tx => {
      await writer.verifyDrainTransaction(1, 'g1', tx)
      entered()
      await wait
    })
    await ready
    const freeze = controllerDb.query("UPDATE hackmd_write_fence SET phase='frozen' WHERE id=1")
    try {
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await admin.query("SELECT wait_event_type FROM pg_stat_activity WHERE query LIKE 'UPDATE hackmd_write_fence SET phase=%' AND state='active'")
        if (rows.some(row => row.wait_event_type === 'Lock')) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert(blocked)
    } finally { release(); await write; await freeze }
    await assert.rejects(verify(1, 'g1'), /fence closed/)
  })
})
