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
    for (const migration of ['20261124130000-write-fence-membership-postgres', '20261124140000-write-fence-release-journal', '20261126110000-realtime-peer-certificates', '20261126140000-realtime-peer-rotation', '20261202100000-peer-rotation-container-id']) {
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
    const locked = await db.transaction()
    try {
      await db.query('SELECT id FROM hackmd_write_fence_membership_lock WHERE id=1 FOR UPDATE', { transaction: locked })
      let checks = 0
      const attempt = rotation.reserve(a, [b.podUID], { assertReady: () => {
        if (++checks > 1) throw new Error('stale peer readiness observation')
      } })
      const rejected = assert.rejects(attempt, /stale peer readiness observation/)
      await locked.rollback()
      await rejected
    } finally { if (!locked.finished) await locked.rollback() }
    assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 0)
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
    const { NoteAuthority } = require('../../lib/realtime/noteAuthority')
    const { NoteOperationJournal } = require('../../lib/realtime/noteOperationJournal')
    for (const migration of ['20261126100000-realtime-note-authority', '20261126120000-realtime-operation-journal']) {
      await require('../../lib/migrations/' + migration).up({ sequelize: db })
    }
    const noteId = randomUUID()
    const authority = new NoteAuthority(db, a)
    const generation = await authority.acquire(noteId, 1)
    const journal = new NoteOperationJournal(db, authority)
    await journal.append({ noteId, generation, epoch: 1, operationId: randomUUID(), baseRevision: 0, appliedRevision: 1, operation: [4, '-R'], receiptPrincipal: 'session:rotation-test' })
    await registry.revoke(a, 'operator', 1, 1)
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /surviving peer required/)
    await registry.register(next)
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /certificate binding missing/)
    await registry.register(next, { peerFingerprint: Array(32).fill('DD').join(':') })
    await assert.rejects(rotation.reconcile(evidence, 'operator', 1), /authority requires recovery/)
    assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 1)
    const replacementAuthority = new NoteAuthority(db, next)
    const previous = { ...a, generation, persistenceReviewed: true }
    await assert.rejects(replacementAuthority.recoverRetired(noteId, previous, 1), /pending journal replay/)
    await db.query("CREATE TABLE rotation_replay_fixture (content text, authorship jsonb); INSERT INTO rotation_replay_fixture VALUES ('BASE','[]')")
    assert.equal(await replacementAuthority.recoverRetired(noteId, previous, 1, {
      load: async transaction => (await db.query('SELECT * FROM rotation_replay_fixture FOR UPDATE', { transaction }))[0][0],
      updateAuthorship: (operation, author, authorship) => authorship,
      persist: (result, transaction) => db.query('UPDATE rotation_replay_fixture SET content=:content', { replacements: { content: result.content }, transaction })
    }), '2')
    assert.equal((await db.query('SELECT content FROM rotation_replay_fixture'))[0][0].content, 'BASE-R')
    assert.deepEqual(await replacementAuthority.resolveOwner(noteId, 1), { ...next, generation: '2' })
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
    assert.equal(await rotation.reserve(a, [b.podUID], { containerID: 'containerd://old' }), true)
    assert.equal(await rotation.reserve(b), false)
    await assert.rejects(db.query("UPDATE hackmd_write_fence SET phase='draining',epoch=2 WHERE id=1"), /reservation active/)
    assert.equal(await rotation.completeReadyReplacement(a), false)
    assert.equal(await rotation.completeReadyReplacement(b), false)
    assert.equal(await registry.retire(a), true)
    assert.equal(await rotation.reserve(b), false)
    await registry.register(next, { peerFingerprint: Array(32).fill('EE').join(':') })
    assert.equal(await rotation.completeReadyReplacement(next, 0), false)
    assert.equal(await rotation.completeReadyReplacement(next, Date.now() + 1000, { containerID: 'containerd://old' }), false)
    const observation = { containerID: 'containerd://new' }
    let checks = 0
    await assert.rejects(rotation.completeReadyReplacement(next, 0, { ...observation,
      assertReady: () => {
        if (++checks === 4) throw new Error('stale peer readiness observation')
      } }), /stale peer readiness observation/)
    assert.equal((await db.query('SELECT id FROM hackmd_realtime_peer_rotation'))[0].length, 1)
    assert.equal(await rotation.completeReadyReplacement(next, 0, observation), true)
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
      const models = require('../../lib/initModels')(db)
      await models.sequelize.sync()
      const noteId = randomUUID()
      await models.Note.bulkCreate([{ id: noteId, title: 'BASE', content: 'BASE', authorship: [] }])
      const { NoteAuthority } = require('../../lib/realtime/noteAuthority')
      const { NoteOperationJournal } = require('../../lib/realtime/noteOperationJournal')
      const authority = new NoteAuthority(db, replacement)
      const generation = await authority.acquire(noteId, 2)
      const journal = new NoteOperationJournal(db, authority)
      const operation = { noteId, generation, epoch: 2, operationId: randomUUID(), baseRevision: 0, appliedRevision: 1, operation: [4, '-R'], receiptPrincipal: 'session:cli-recovery' }
      await journal.append(operation)
      const secondNoteId = randomUUID()
      await models.Note.bulkCreate([{ id: secondNoteId, title: 'NEXT', content: 'NEXT', authorship: [] }])
      const secondGeneration = await authority.acquire(secondNoteId, 2)
      await journal.append({ ...operation, noteId: secondNoteId, generation: secondGeneration, operationId: randomUUID(), operation: [4, '-S'] })
      const reserveInChild = `
        const assert = require('node:assert/strict')
        const Sequelize = require('sequelize')
        const { NotePeerRotation } = require('./lib/realtime/notePeerRotation')
        const db = new Sequelize(process.env.HACKMD_TEST_ROTATION_POSTGRES_URL, { logging: false })
        async function main () {
          const [identity, survivor] = process.argv.slice(1)
          assert.equal(await new NotePeerRotation(db).reserve(JSON.parse(identity), [survivor]), true)
          // Deliberately skip client cleanup after the managed transaction commits.
          process.kill(process.pid, 'SIGKILL')
        }
        main().catch(error => {
          console.error(error)
          process.exit(1)
        })
      `
      await assert.rejects(exec(process.execPath, ['-e', reserveInChild, JSON.stringify(replacement), b.podUID], {
        cwd: path.resolve(__dirname, '../..')
      }), { signal: 'SIGKILL' })
      const next = { podUID: 'cli-replacement', processBootID: randomUUID() }
      await registry.register(next, { peerFingerprint: Array(32).fill('FF').join(':') })
      const urlFile = path.join(dir, 'database-url')
      const configFile = path.join(dir, 'controller.json')
      const evidenceFile = path.join(dir, 'evidence.json')
      await fs.writeFile(urlFile, process.env.HACKMD_TEST_ROTATION_POSTGRES_URL, { mode: 0o600 })
      await fs.writeFile(configFile, JSON.stringify({ hackmdRoot: path.resolve(__dirname, '../..'), databaseUrlFile: urlFile, owner: 'cli-operator', ttlMs: 30000, intervalMs: 10000 }))
      const run = async (command, ...args) => JSON.parse((await exec(process.execPath, [process.env.HACKMD_TEST_ROTATION_CLI, command, '--controller-config', configFile, ...args])).stdout)
      const report = await run('inspect-fence')
      assert.equal(report.rotation.podUID, replacement.podUID)
      assert.equal(report.rotation.processBootID, replacement.processBootID)
      assert.equal(Number(report.rotation.epoch), 2)
      await fs.writeFile(evidenceFile, JSON.stringify({ ...report.rotation, epoch: Number(report.rotation.epoch), ownerTerminated: true, persistenceReviewed: true, replacementReady: true, replacement: next, noteId, generation }))
      assert.equal((await run('revoke-boot', '--evidence', evidenceFile)).revoked, true)
      const validEvidence = JSON.parse(await fs.readFile(evidenceFile, 'utf8'))
      const unbound = { podUID: 'cli-unbound', processBootID: randomUUID() }
      await registry.register(unbound)
      const readRecoveryState = async () => {
        const replacements = { noteId }
        const [rows] = await db.query(`SELECT n.content, a.generation, a.pod_uid, a.boot_id,
          (SELECT count(*) FROM hackmd_realtime_operation_checkpoint WHERE note_id=n.id) AS checkpoints
          FROM "Notes" n JOIN hackmd_realtime_note_authority a ON a.note_id=n.id
          WHERE n.id=:noteId`, { replacements })
        return { note: rows[0], rotation: (await run('inspect-fence')).rotation }
      }
      const beforeInvalid = await readRecoveryState()
      for (const [invalid, expected] of [
        [{ reservedAt: '2000-01-01T00:00:00Z' }, /reservation mismatch/],
        [{ generation: '99' }, /authority changed/],
        [{ replacement: unbound }, /certificate binding missing/]
      ]) {
        await fs.writeFile(evidenceFile, JSON.stringify({ ...validEvidence, ...invalid }))
        await assert.rejects(run('recover-rotation-note', '--evidence', evidenceFile), expected)
        assert.deepEqual(await readRecoveryState(), beforeInvalid)
        await db.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()')
      }
      await registry.retire(unbound)
      await fs.writeFile(evidenceFile, JSON.stringify(validEvidence))
      await db.query("CREATE FUNCTION rotation_recovery_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected authority transfer failure'; END $$; CREATE TRIGGER rotation_recovery_test_fail BEFORE UPDATE ON hackmd_realtime_note_authority FOR EACH ROW EXECUTE FUNCTION rotation_recovery_test_fail()")
      await assert.rejects(run('recover-rotation-note', '--evidence', evidenceFile), /injected authority transfer failure/)
      assert.equal((await models.Note.findByPk(noteId)).content, 'BASE')
      assert.equal((await run('inspect-fence')).rotation.processBootID, replacement.processBootID)
      await db.query('DROP TRIGGER rotation_recovery_test_fail ON hackmd_realtime_note_authority')
      // Expire the failed operator's lease in this fixture instead of waiting for its TTL.
      await db.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()')
      const recovered = await run('recover-rotation-note', '--evidence', evidenceFile)
      assert.deepEqual(recovered, { recovered: true, noteId, generation: '2', replacement: next })
      assert.equal((await models.Note.findByPk(noteId)).content, 'BASE-R')
      await assert.rejects(run('reconcile-rotation', '--evidence', evidenceFile), /authority requires recovery/)
      assert.deepEqual((await run('inspect-fence')).rotation, report.rotation)
      assert.equal((await models.Note.findByPk(secondNoteId)).content, 'NEXT')
      await db.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()')
      const evidence = JSON.parse(await fs.readFile(evidenceFile, 'utf8'))
      await fs.writeFile(evidenceFile, JSON.stringify({ ...evidence, noteId: secondNoteId, generation: secondGeneration }))
      assert.deepEqual(await run('recover-rotation-note', '--evidence', evidenceFile), { recovered: true, noteId: secondNoteId, generation: '2', replacement: next })
      assert.equal((await models.Note.findByPk(noteId)).content, 'BASE-R')
      assert.equal((await models.Note.findByPk(secondNoteId)).content, 'NEXT-S')
      const result = await run('reconcile-rotation', '--evidence', evidenceFile)
      assert.equal(result.reconciled, true)
      const after = await run('inspect-fence')
      assert.equal(after.rotation, null)
      assert.equal(after.lease.active, false)
      await assert.rejects(run('reconcile-rotation', '--evidence', evidenceFile), /reservation mismatch/)
      assert.equal((await run('inspect-fence')).rotation, null)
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
