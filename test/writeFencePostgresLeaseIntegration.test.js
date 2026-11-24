/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { WriteFenceLease } = require('../lib/writeFenceLease')
const { WriteFencePostgresLeaseAdapter } = require('../lib/writeFencePostgresLeaseAdapter')

const url = process.env.HACKMD_TEST_POSTGRES_URL

;(url ? describe : describe.skip)('PostgreSQL write fence lease integration', () => {
  let db
  let a
  let b
  let schema
  before(async () => {
    db = new Sequelize(url, { logging: false })
    schema = 'fence_lease_test_' + process.pid
    await db.query('CREATE SCHEMA "' + schema + '"')
    await db.query('CREATE TABLE "' + schema + '".hackmd_write_fence_lease (id smallint PRIMARY KEY, owner text, token bigint NOT NULL, expires_at timestamptz)')
    await db.query('INSERT INTO "' + schema + '".hackmd_write_fence_lease VALUES (1, NULL, 0, NULL)')
    const options = { logging: false, dialectOptions: { options: '-c search_path=' + schema } }
    a = new Sequelize(url, options)
    b = new Sequelize(url, options)
  })
  after(async () => {
    if (a) await a.close()
    if (b) await b.close()
    if (db) {
      if (schema) await db.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
      await db.close()
    }
  })

  it('grants one owner, fences expired owner, and never reuses tokens', async () => {
    const first = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(a))
    const second = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(b))
    const outcomes = await Promise.allSettled([first.acquire('a', 30000), second.acquire('b', 30000)])
    assert.strictEqual(outcomes.filter(r => r.status === 'fulfilled').length, 1)
    const winner = outcomes[0].status === 'fulfilled' ? first : second
    const loser = winner === first ? second : first
    const winnerName = winner === first ? 'a' : 'b'
    const loserName = winner === first ? 'b' : 'a'
    const token = outcomes.find(r => r.status === 'fulfilled').value
    await db.query('UPDATE "' + schema + '".hackmd_write_fence_lease SET expires_at = clock_timestamp() - interval \'1 second\' WHERE id = 1')
    assert.strictEqual(await new WriteFencePostgresLeaseAdapter(a).authorize({ owner: winnerName, token }), false)
    const next = await loser.acquire(loserName, 30000)
    const verifier = new WriteFencePostgresLeaseAdapter(a)
    assert.strictEqual(await verifier.authorize({ owner: loserName, token: next }), true)
    assert.strictEqual(await verifier.authorize({ owner: winnerName, token }), false)
    assert.strictEqual(await verifier.authorize({ owner: winnerName, token: next }), false)
    assert.ok(next > token)
    await assert.rejects(winner.renew(winnerName, token, 30000), /lease lost/)
    await assert.rejects(winner.release(winnerName, token), /lease lost/)
    await loser.renew(loserName, next, 30000)
    await loser.release(loserName, next)
    assert.strictEqual(await verifier.authorize({ owner: loserName, token: next }), false)
  })
})
