/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { WriteFenceStore } = require('../lib/writeFenceStore')
const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')

const postgresUrl = process.env.HACKMD_TEST_POSTGRES_URL

;(postgresUrl ? describe : describe.skip)('write fence PostgreSQL CAS integration', () => {
  let db
  before(async () => {
    db = new Sequelize(postgresUrl, { logging: false })
  })
  after(async () => { if (db) await db.close() })

  // Use an isolated schema because TEMP tables are connection-local.
  it('accepts one competing CAS and rejects the stale writer', async () => {
    const schema = 'fence_test_' + process.pid
    await db.query('CREATE SCHEMA IF NOT EXISTS "' + schema + '"')
    try {
      await db.query('CREATE TABLE "' + schema + '".hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
      await db.query('INSERT INTO "' + schema + '".hackmd_write_fence VALUES (1, 1, 0, \'open\', NULL)')
      const a = new Sequelize(postgresUrl, { logging: false, dialectOptions: { options: '-c search_path=' + schema } })
      const b = new Sequelize(postgresUrl, { logging: false, dialectOptions: { options: '-c search_path=' + schema } })
      try {
        const storeA = new WriteFenceStore(new WriteFencePostgresAdapter(a))
        const storeB = new WriteFenceStore(new WriteFencePostgresAdapter(b))
        const [r1, r2] = await Promise.allSettled([
          storeA.transition({ type: 'begin', epoch: 1, generation: 'g1' }),
          storeB.transition({ type: 'begin', epoch: 1, generation: 'g1' })
        ])
        assert.strictEqual([r1, r2].filter(r => r.status === 'fulfilled').length, 1)
        assert.strictEqual([r1, r2].filter(r => r.status === 'rejected').length, 1)
        assert.strictEqual((await storeA.read()).record.phase, 'draining')
        assert.strictEqual(await storeB.canAdmit(0), false)
        // Reconstruct the client as after a process restart: persisted epoch
        // and phase must remain authoritative, not process-local defaults.
        const restarted = new WriteFenceStore(new WriteFencePostgresAdapter(b))
        assert.strictEqual((await restarted.read()).record.epoch, 1)
        assert.strictEqual(await restarted.canAdmit(0), false)
        await assert.rejects(restarted.transition({ type: 'begin', epoch: 1, generation: 'old' }), /invalid begin/)
        await assert.rejects(restarted.transition({ type: 'freeze', epoch: 0, generation: 'g1' }), /invalid freeze/)
        await restarted.transition({ type: 'freeze', epoch: 1, generation: 'g1' })
        await restarted.transition({ type: 'release', epoch: 1, generation: 'g1' })
        await restarted.transition({ type: 'complete', epoch: 1, generation: 'g1' })
        assert.strictEqual(await restarted.canAdmit(0), false)
        assert.strictEqual(await restarted.canAdmit(1), true)
      } finally {
        await Promise.all([a.close(), b.close()])
      }
    } finally {
      await db.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
    }
  })
})
