/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { WriteFenceStore } = require('../lib/writeFenceStore')
const { WriteFenceLease } = require('../lib/writeFenceLease')
const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
const { WriteFencePostgresLeaseAdapter } = require('../lib/writeFencePostgresLeaseAdapter')

const url = process.env.HACKMD_TEST_POSTGRES_URL

;(url ? describe : describe.skip)('PostgreSQL lease-guarded fence CAS', () => {
  let admin
  let a
  let b
  let schema
  before(async () => {
    admin = new Sequelize(url, { logging: false })
    schema = 'fence_guard_' + process.pid
    await admin.query('CREATE SCHEMA "' + schema + '"')
    await admin.query('CREATE TABLE "' + schema + '".hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await admin.query('CREATE TABLE "' + schema + '".hackmd_write_fence_lease (id smallint PRIMARY KEY, owner text, token bigint NOT NULL, expires_at timestamptz)')
    await admin.query('INSERT INTO "' + schema + '".hackmd_write_fence VALUES (1, 1, 0, \'open\', NULL)')
    await admin.query('INSERT INTO "' + schema + '".hackmd_write_fence_lease VALUES (1, NULL, 0, NULL)')
    const opts = { logging: false, dialectOptions: { options: '-c search_path=' + schema } }
    a = new Sequelize(url, opts)
    b = new Sequelize(url, opts)
    await require('../lib/migrations/20261124140000-write-fence-release-journal').up({ sequelize: a })
  })
  after(async () => {
    if (a) await a.close()
    if (b) await b.close()
    if (admin) {
      if (schema) await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
      await admin.close()
    }
  })

  it('rejects a transition queued behind a lease lock until after expiry', async () => {
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(a))
    const lease = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(a))
    const token = await lease.acquire('expiry-race', 1000)
    const blocker = await admin.transaction()
    try {
      await admin.query('SELECT id FROM "' + schema + '".hackmd_write_fence_lease WHERE id = 1 FOR UPDATE', { transaction: blocker })
      let finished = false
      const pending = store.transitionWithLease({ type: 'begin', epoch: 1, generation: 'g1' }, 'expiry-race', token)
        .then(() => { finished = true }, err => { finished = true; throw err })
      // Wait beyond TTL while the CAS is blocked on the row lock.
      await new Promise(resolve => setTimeout(resolve, 1300))
      assert.strictEqual(finished, false)
      await blocker.commit()
      await assert.rejects(pending, /lease lost/)
      assert.strictEqual((await store.read()).record.phase, 'open')
    } finally {
      if (!blocker.finished) await blocker.rollback()
    }
  })

  it('requires live owner and token for atomic state transitions', async () => {
    const storeA = new WriteFenceStore(new WriteFencePostgresAdapter(a))
    const storeB = new WriteFenceStore(new WriteFencePostgresAdapter(b))
    const leaseA = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(a))
    const leaseB = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(b))
    const tokenA = await leaseA.acquire('a', 30000)
    await assert.rejects(storeB.transitionWithLease({ type: 'begin', epoch: 1, generation: 'g1' }, 'b', tokenA), /lease lost/)
    await storeA.transitionWithLease({ type: 'begin', epoch: 1, generation: 'g1' }, 'a', tokenA)
    await admin.query('UPDATE "' + schema + '".hackmd_write_fence_lease SET expires_at = clock_timestamp() - interval \'1 second\'')
    const tokenB = await leaseB.acquire('b', 30000)
    assert.ok(tokenB > tokenA)
    await assert.rejects(storeA.transitionWithLease({ type: 'freeze', epoch: 1, generation: 'g1' }, 'a', tokenA), /lease lost/)
    await storeB.transitionWithLease({ type: 'freeze', epoch: 1, generation: 'g1' }, 'b', tokenB)
    assert.strictEqual((await storeA.read()).record.phase, 'frozen')
    await leaseB.release('b', tokenB)
    await assert.rejects(storeB.transitionWithLease({ type: 'release', epoch: 1, generation: 'g1' }, 'b', tokenB), /lease lost/)
  })
})
