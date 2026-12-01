/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const Sequelize = require('sequelize')
const { randomUUID } = require('crypto')
const { NotePeerRotation } = require('../../lib/realtime/notePeerRotation')
const { WriteFencePostgresMembership } = require('../../lib/writeFencePostgresMembership')
const describePG = process.env.HACKMD_TEST_ROTATION_POSTGRES_URL ? describe : describe.skip

describePG('PostgreSQL peer rotation reservation', function () {
  this.timeout(20000)
  let db, registry, rotation
  const a = { podUID: 'a', processBootID: randomUUID() }
  const b = { podUID: 'b', processBootID: randomUUID() }
  const replacement = { ...a, processBootID: randomUUID() }
  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_ROTATION_POSTGRES_URL)
    assert(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/hackmd_rotation_test')
    db = new Sequelize(url.href, { logging: false })
    await db.query("CREATE TABLE hackmd_write_fence (id integer PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL); INSERT INTO hackmd_write_fence VALUES (1,1,1,'open')")
    for (const migration of ['20261124130000-write-fence-membership-postgres', '20261124140000-write-fence-release-journal', '20261126110000-realtime-peer-certificates', '20261126140000-realtime-peer-rotation']) {
      await require('../../lib/migrations/' + migration).up({ sequelize: db })
    }
    registry = new WriteFencePostgresMembership(db)
    rotation = new NotePeerRotation(db)
    await registry.register(a, { peerFingerprint: Array(32).fill('AA').join(':') })
    await registry.register(b, { peerFingerprint: Array(32).fill('BB').join(':') })
  })
  after(async () => { if (db) await db.close() })
  it('blocks competing reservations, drain and stale replacement evidence', async () => {
    assert.equal(await rotation.reserve(a, []), false)
    assert.equal(await rotation.reserve(a, [b.podUID]), true)
    assert.equal(await rotation.reserve(b), false)
    await assert.rejects(db.query("UPDATE hackmd_write_fence SET phase='draining',epoch=2 WHERE id=1"), /reservation active/)
    assert.equal(await rotation.completeReadyReplacement(a), false)
    assert.equal(await rotation.completeReadyReplacement(b), false)
    assert.equal(await registry.retire(a), true)
    assert.equal(await rotation.reserve(b), false)
    await registry.register(replacement, { peerFingerprint: Array(32).fill('CC').join(':') })
    assert.equal(await rotation.completeReadyReplacement(replacement, 0), false)
    assert.equal(await rotation.completeReadyReplacement(replacement, Date.now() + 1000), true)
    await db.query("UPDATE hackmd_write_fence SET phase='draining',epoch=2 WHERE id=1")
    assert.equal(await rotation.reserve(b), false)
    await db.query("UPDATE hackmd_write_fence SET phase='open' WHERE id=1")
  })
  it('serializes competing reservations and a waiting drain', async () => {
    const [first, second] = await Promise.all([rotation.reserve(replacement, [b.podUID]), rotation.reserve(b, [replacement.podUID])])
    assert.equal(Number(first) + Number(second), 1)
    await assert.rejects(db.query("UPDATE hackmd_write_fence SET phase='draining' WHERE id=1"), /reservation active/)
  })
})
