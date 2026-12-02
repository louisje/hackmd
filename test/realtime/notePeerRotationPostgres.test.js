/* eslint-env mocha */
/* global AbortController */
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
    await db.query("CREATE TABLE hackmd_write_fence (id integer PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text); INSERT INTO hackmd_write_fence VALUES (1,1,1,'open',NULL)")
    for (const migration of ['20261124130000-write-fence-membership-postgres', '20261124140000-write-fence-release-journal', '20261126110000-realtime-peer-certificates', '20261126140000-realtime-peer-rotation']) {
      await require('../../lib/migrations/' + migration).up({ sequelize: db })
    }
    registry = new WriteFencePostgresMembership(db)
    rotation = new NotePeerRotation(db)
    await registry.register(a, { peerFingerprint: Array(32).fill('AA').join(':') })
    await registry.register(b, { peerFingerprint: Array(32).fill('BB').join(':') })
  })
  after(async () => { if (db) await db.close() })
  it('bounds membership and fence lock waits and rolls back aborted reservations', async function () {
    this.timeout(30000)
    for (const table of ['hackmd_write_fence_membership_lock', 'hackmd_write_fence']) {
      const holder = await db.transaction()
      try {
        await db.query('SELECT id FROM ' + table + ' WHERE id=1 FOR UPDATE', { transaction: holder })
        await assert.rejects(rotation.reserve(a, [b.podUID], { deadline: Date.now() + 500 }), /timeout|deadline/i)
      } finally { await holder.rollback() }
      assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 0)
    }
    const controller = new AbortController()
    const holder = await db.transaction()
    try {
      await db.query('SELECT id FROM hackmd_write_fence_membership_lock WHERE id=1 FOR UPDATE', { transaction: holder })
      const attempt = rotation.reserve(a, [b.podUID], { signal: controller.signal, deadline: Date.now() + 10000 })
      const rejected = assert.rejects(attempt, /abort/i)
      controller.abort()
      await holder.rollback()
      await rejected
    } finally { if (!holder.finished) await holder.rollback() }
    assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 0)
    const committed = new AbortController()
    assert.equal(await rotation.reserve(a, [b.podUID], { signal: committed.signal, deadline: Date.now() + 10000 }), true)
    committed.abort()
    assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 1)
    // Fixture reset only; production never deletes a committed reservation on abort.
    await db.query('DELETE FROM hackmd_realtime_peer_rotation')
  })
  it('preserves committed reservation when shutdown precedes the commit result', async function () {
    this.timeout(30000)
    const { createCredentialLifecycle } = require('../../lib/realtime/notePeerCredentialLifecycle')
    const original = db.transaction
    let committed, release, finished
    const commitSeen = new Promise(resolve => { committed = resolve })
    const response = new Promise(resolve => { release = resolve })
    const settled = new Promise(resolve => { finished = resolve })
    let rotations = 0
    let time = 0
    const timers = new Map()
    let sequence = 0
    const lifecycle = createCredentialLifecycle({
      expiresAt: 48 * 3600000,
      enabled: true,
      now: () => time,
      random: () => 0,
      schedule: (fn, delay) => { const id = ++sequence; timers.set(id, { fn, delay }); return id },
      cancel: id => timers.delete(id),
      canRotate: async ({ signal }) => {
        try { return await rotation.reserve(a, [b.podUID], { signal, deadline: Date.now() + 15000 }) } finally { finished() }
      },
      onRotate: () => { rotations++ }
    })
    // Hold the successful managed-transaction response after the actual PG COMMIT.
    db.transaction = async function (...args) {
      const result = await original.apply(this, args)
      committed()
      await response
      return result
    }
    try {
      lifecycle.start()
      time = 24 * 3600000
      const due = [...timers]
      const checks = Promise.all(due.map(([id, timer]) => { if (timers.delete(id)) return timer.fn() }))
      await commitSeen
      lifecycle.close()
      assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 1)
      release()
      await settled
      await checks
      assert.equal(rotations, 0)
      assert.equal(timers.size, 0)
      assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 1)
    } finally {
      lifecycle.close()
      release()
      db.transaction = original
    }
    // Fixture reset only.
    await db.query('DELETE FROM hackmd_realtime_peer_rotation')
  })
  it('reconciles only exact retired reservations with a bound ready replacement and live lease', async () => {
    await db.query("CREATE TABLE hackmd_write_fence_lease (id integer PRIMARY KEY, owner text, token bigint, expires_at timestamptz); INSERT INTO hackmd_write_fence_lease VALUES (1,'operator',1,clock_timestamp()+interval '1 hour')")
    assert.equal(await rotation.reserve(a, [b.podUID]), true)
    const [[row]] = await db.query('SELECT reserved_at::text AS "reservedAt" FROM hackmd_realtime_peer_rotation')
    const next = { podUID: 'new-a', processBootID: randomUUID() }
    const evidence = { ...a, ...row, epoch: 1, ownerTerminated: true, persistenceReviewed: true, replacementReady: true, replacement: next }
    await assert.rejects(rotation.reconcile(evidence, 'operator', 2), /lease lost/)
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /still registered/)
    await registry.retire(a)
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /surviving peer required/)
    await registry.register(next)
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /certificate binding missing/)
    await registry.register(next, { peerFingerprint: Array(32).fill('DD').join(':') })
    await assert.rejects(rotation.reconcile({ ...evidence, replacementReady: false }, 'operator', 1), /evidence required/)
    await assert.rejects(rotation.reconcile({ ...evidence, reservedAt: '2000-01-01T00:00:00Z' }, 'operator', 1), /reservation mismatch/)
    await db.query("CREATE FUNCTION rotation_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected rollback'; END $$; CREATE TRIGGER rotation_test_fail BEFORE UPDATE ON hackmd_write_fence FOR EACH ROW EXECUTE FUNCTION rotation_test_fail()")
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /injected rollback/)
    await db.query('DROP TRIGGER rotation_test_fail ON hackmd_write_fence')
    assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 1)
    await db.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()')
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /lease lost/)
    await db.query("UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()+interval '1 hour'")
    // Expire the lease after DELETE, before the transaction's final lease check.
    await db.query('CREATE FUNCTION rotation_test_expire() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp(); RETURN NEW; END $$; CREATE TRIGGER rotation_test_expire BEFORE UPDATE ON hackmd_write_fence FOR EACH ROW EXECUTE FUNCTION rotation_test_expire()')
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /lease lost/)
    await db.query('DROP TRIGGER rotation_test_expire ON hackmd_write_fence')
    assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 1)
    assert.equal((await rotation.reconcile(evidence, 'operator', 1)).reconciled, true)
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /reservation mismatch/)
    await registry.retire(next)
    await registry.register(replacement, { peerFingerprint: Array(32).fill('CC').join(':') })
  })
  it('blocks competing reservations, drain and stale replacement evidence', async () => {
    const a = { podUID: replacement.podUID, processBootID: replacement.processBootID }
    const next = { ...a, processBootID: randomUUID() }
    assert.equal(await rotation.reserve(a, []), false)
    assert.equal(await rotation.reserve(a, [b.podUID]), true)
    assert.equal(await rotation.reserve(b), false)
    await assert.rejects(db.query("UPDATE hackmd_write_fence SET phase='draining',epoch=2 WHERE id=1"), /reservation active/)
    assert.equal(await rotation.completeReadyReplacement(a), false)
    assert.equal(await rotation.completeReadyReplacement(b), false)
    assert.equal(await registry.retire(a), true)
    assert.equal(await rotation.reserve(b), false)
    await registry.register(next, { peerFingerprint: Array(32).fill('EE').join(':') })
    assert.equal(await rotation.completeReadyReplacement(next, 0), false)
    assert.equal(await rotation.completeReadyReplacement(next, Date.now() + 1000), true)
    replacement.processBootID = next.processBootID
    await db.query("UPDATE hackmd_write_fence SET phase='draining',epoch=2 WHERE id=1")
    assert.equal(await rotation.reserve(b), false)
    await db.query("UPDATE hackmd_write_fence SET phase='open' WHERE id=1")
  })
  const itCLI = process.env.HACKMD_TEST_ROTATION_CLI ? it : it.skip
  itCLI('reconciles through an independent CLI process and releases the controller lease', async function () {
    this.timeout(120000)
    const fs = require('fs').promises
    const path = require('path')
    const os = require('os')
    const { promisify } = require('util')
    const exec = promisify(require('child_process').execFile)
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rotation-cli-'))
    try {
      await db.query('UPDATE hackmd_write_fence_lease SET owner=NULL, expires_at=NULL')
      assert.equal(await rotation.reserve(replacement, [b.podUID]), true)
      await registry.retire(replacement)
      const next = { podUID: 'cli-replacement', processBootID: randomUUID() }
      await registry.register(next, { peerFingerprint: Array(32).fill('FF').join(':') })
      const urlFile = path.join(dir, 'database-url')
      const configFile = path.join(dir, 'controller.json')
      const evidenceFile = path.join(dir, 'evidence.json')
      await fs.writeFile(urlFile, process.env.HACKMD_TEST_ROTATION_POSTGRES_URL, { mode: 0o600 })
      await fs.writeFile(configFile, JSON.stringify({ hackmdRoot: path.resolve(__dirname, '../..'), databaseUrlFile: urlFile, owner: 'cli-operator', ttlMs: 30000, intervalMs: 10000 }))
      const run = async (command, ...args) => JSON.parse((await exec(process.execPath, [process.env.HACKMD_TEST_ROTATION_CLI, command, '--controller-config', configFile, ...args])).stdout)
      const report = await run('inspect-fence')
      assert.equal(report.rotation.processBootID, replacement.processBootID)
      await fs.writeFile(evidenceFile, JSON.stringify({ ...report.rotation, epoch: Number(report.rotation.epoch), ownerTerminated: true, persistenceReviewed: true, replacementReady: true, replacement: next }))
      const result = await run('reconcile-rotation', '--evidence', evidenceFile)
      assert.equal(result.reconciled, true)
      const after = await run('inspect-fence')
      assert.equal(after.rotation, null)
      assert.equal(after.lease.active, false)
      await registry.retire(next)
      replacement.processBootID = randomUUID()
      await registry.register(replacement)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
  it('serializes competing reservations and a waiting drain', async () => {
    const [first, second] = await Promise.all([rotation.reserve(replacement, [b.podUID]), rotation.reserve(b, [replacement.podUID])])
    assert.equal(Number(first) + Number(second), 1)
    await assert.rejects(db.query("UPDATE hackmd_write_fence SET phase='draining' WHERE id=1"), /reservation active/)
  })
})
