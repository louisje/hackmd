/* eslint-env mocha */
'use strict'
const assert = require('assert')
const Sequelize = require('sequelize')
const { WriteFencePostgresMembership } = require('../lib/writeFencePostgresMembership')
const describePG = process.env.HACKMD_TEST_SESSION_POSTGRES_URL ? describe : describe.skip

describePG('PostgreSQL membership barrier', function () {
  this.timeout(15000)
  let db, registry
  const a = { podUID: 'a', processBootID: 'boot-a' }
  const b = { podUID: 'b', processBootID: 'boot-b' }
  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_SESSION_POSTGRES_URL)
    assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/hackmd_session_test')
    db = new Sequelize(url.href, { logging: false })
    await require('../lib/migrations/20261124130000-write-fence-membership-postgres').up({ sequelize: db })
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text); INSERT INTO hackmd_write_fence VALUES (1,1,1,\'open\',NULL) ON CONFLICT (id) DO UPDATE SET phase=\'open\', generation=NULL')
    await require('../lib/migrations/20261124140000-write-fence-release-journal').up({ sequelize: db })
    registry = new WriteFencePostgresMembership(db)
  })
  after(async () => { if (db) await db.close() })
  it('atomically binds peer certificates during membership admission', async () => {
    await require('../lib/migrations/20261126110000-realtime-peer-certificates').up({ sequelize: db })
    const first = { podUID: 'peer-atomic-a', processBootID: 'a1' }
    const second = { podUID: 'peer-atomic-b', processBootID: 'b1' }
    const fingerprint = Array(32).fill('AC').join(':')
    const fresh = Array(32).fill('BC').join(':')
    await registry.register(first, { peerFingerprint: fingerprint })
    await registry.register(first, { peerFingerprint: fingerprint })
    await assert.rejects(registry.register(second, { peerFingerprint: fingerprint }), /already bound/)
    assert(!(await registry.list()).some(member => member.podUID === second.podUID))
    await registry.retire(first)
    await assert.rejects(registry.register(second, { peerFingerprint: fingerprint }), /already bound/)
    assert(!(await registry.list()).some(member => member.podUID === second.podUID))
    await registry.register(second, { peerFingerprint: fresh })
    await registry.retire(second)
  })
  it('rejects unknown and stale boot identities inside writer transactions', async () => {
    const { WriteFencePostgresWriter } = require('../lib/writeFencePostgresWriter')
    await registry.register(a)
    const writer = new WriteFencePostgresWriter(db, a)
    assert.strictEqual(await writer.run(1, async () => 'ok'), 'ok')
    for (const identity of [b, { ...a, processBootID: 'stale' }]) {
      await assert.rejects(new WriteFencePostgresWriter(db, identity).run(1, async () => assert.fail('must not execute')), /membership revoked/)
    }
  })
  it('waits for admitted writes before retirement and fences the retired boot', async () => {
    const { WriteFencePostgresWriter } = require('../lib/writeFencePostgresWriter')
    const identity = { podUID: 'retire', processBootID: 'old' }
    await registry.register(identity)
    const writer = new WriteFencePostgresWriter(db, identity)
    let release, entered
    const waiting = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const writing = writer.run(1, async () => { entered(); await waiting })
    await started
    const retiring = registry.retire(identity)
    try {
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")
        if (rows[0].n) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert(blocked)
    } finally { release(); await writing; assert(await retiring) }
    await assert.rejects(writer.run(1, async () => assert.fail('retired writer')), /membership revoked/)
    await assert.rejects(registry.register(identity), /retired Pod boot/)
    const replacement = { ...identity, processBootID: 'new' }
    await registry.register(replacement)
    assert.strictEqual(await registry.retire(identity), false)
    assert.strictEqual(await new WriteFencePostgresWriter(db, replacement).run(1, async () => 'ok'), 'ok')
    assert(await registry.retire(replacement))
    await assert.rejects(registry.register(identity), /retired Pod boot/)
    await assert.rejects(registry.register(replacement), /retired Pod boot/)
    const [retired] = await db.query('SELECT boot_id FROM hackmd_write_fence_retired_boots WHERE pod_uid=\'retire\' ORDER BY boot_id')
    assert.deepStrictEqual(retired.map(row => row.boot_id), ['new', 'old'])
  })
  it('atomically releases checkpointed authorities and rolls back retirement on pending journal', async () => {
    await require('../lib/migrations/20261126100000-realtime-note-authority').up({ sequelize: db })
    await require('../lib/migrations/20261126120000-realtime-operation-journal').up({ sequelize: db })
    const { NoteAuthority } = require('../lib/realtime/noteAuthority')
    const identity = { podUID: 'authority-retire', processBootID: 'old' }
    const noteId = '26000000-0000-4000-8000-000000000081'
    await registry.register(identity)
    const authority = new NoteAuthority(db, identity)
    assert.strictEqual(await authority.acquire(noteId, 1), '1')
    await db.query(`INSERT INTO hackmd_realtime_operation_journal (note_id,generation,epoch,operation_id,base_revision,applied_revision,original_operation,operation,authorship_timestamp) VALUES (:noteId,1,1,'26000000-0000-4000-8000-000000000082',0,1,'[]','[]',1)`, { replacements: { noteId } })
    await assert.rejects(registry.retire(identity), /pending journal replay/)
    assert((await registry.list()).some(member => member.podUID === identity.podUID))
    assert.strictEqual((await authority.resolveOwner(noteId, 1)).generation, '1')
    await db.query('INSERT INTO hackmd_realtime_operation_checkpoint VALUES (:noteId,1,1)', { replacements: { noteId } })
    assert(await registry.retire(identity))
    assert.strictEqual(await new NoteAuthority(db, a).resolveOwner(noteId, 1), null)
    assert.strictEqual(await new NoteAuthority(db, a).acquire(noteId, 1), '2')
  })
  it('retires only after shutdown barrier commits admitted and final writes', async () => {
    const { WriteFencePostgresWriter } = require('../lib/writeFencePostgresWriter')
    const { WriteDrainGate } = require('../lib/writeDrainGate')
    const { finishShutdown } = require('../lib/writeFenceShutdown')
    const identity = { podUID: 'shutdown-test', processBootID: 'boot' }
    await registry.register(identity)
    const writer = new WriteFencePostgresWriter(db, identity)
    await db.query('CREATE TABLE IF NOT EXISTS shutdown_test_writes (value text)')
    const gate = new WriteDrainGate()
    let release, entered
    const held = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const write = gate.run(() => writer.run(1, async transaction => {
      await db.query("INSERT INTO shutdown_test_writes VALUES ('admitted')", { transaction })
      entered()
      await held
    }))
    await started
    gate.begin('shutdown')
    const job = {
      waitForInFlight: async () => {},
      getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0, activeRevisionWrites: 0, persistenceErrors: 0 })
    }
    const pending = finishShutdown({
      gate,
      dirtyJob: { ...job, flushDirtyNotes: () => writer.run(1, transaction => db.query("INSERT INTO shutdown_test_writes VALUES ('dirty')", { transaction })) },
      revisionJob: { ...job, flushRevisions: () => writer.run(1, transaction => db.query("INSERT INTO shutdown_test_writes VALUES ('revision')", { transaction })) },
      retire: () => registry.retire(identity)
    })
    try {
      assert((await registry.list()).some(member => member.podUID === identity.podUID))
    } finally { release(); await write; await pending }
    const [rows] = await db.query('SELECT value FROM shutdown_test_writes ORDER BY value')
    assert.deepStrictEqual(rows.map(row => row.value), ['admitted', 'dirty', 'revision'])
    assert(!(await registry.list()).some(member => member.podUID === identity.podUID))
    await assert.rejects(writer.run(1, async () => assert.fail()), /membership revoked/)
  })

  it('serializes registration with a held barrier and rejects boot replacement', async () => {
    await registry.register(a)
    await registry.register(a)
    await assert.rejects(registry.register({ ...a, processBootID: 'new' }), /reconciliation/)
    let release, entered
    const waiting = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { entered = resolve })
    const barrier = registry.withStableMembership([a], async () => { entered(); await waiting })
    await started
    const joining = registry.register(b)
    try {
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")
        if (rows[0].n) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert(blocked)
      assert.deepStrictEqual(await registry.list(), [a])
    } finally { release(); await barrier; await joining }
    await assert.rejects(registry.withStableMembership([a], async () => {}), /mismatch/)
    await db.query("UPDATE hackmd_write_fence SET phase='draining', generation='g' WHERE id=1")
    await assert.rejects(registry.register({ podUID: 'c', processBootID: 'boot-c' }), /open fence/)
  })
  it('requires exact membership and a live lease in the same complete transaction', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence_lease (id smallint PRIMARY KEY, owner text, token bigint NOT NULL, expires_at timestamptz)')
    await db.query("INSERT INTO hackmd_write_fence_lease VALUES (1,'controller',1,clock_timestamp()+interval '1 minute') ON CONFLICT (id) DO UPDATE SET owner='controller',token=1,expires_at=clock_timestamp()+interval '1 minute'")
    await db.query("UPDATE hackmd_write_fence SET phase='releasing', epoch=1, generation='g' WHERE id=1")
    const action = { type: 'complete', epoch: 1, generation: 'g' }
    await assert.rejects(store.transitionWithLease(action, 'controller', 1), /targets required/)
    await assert.rejects(store.transitionWithLease({ ...action, targets: [a] }, 'controller', 1), /membership mismatch/)
    await assert.rejects(store.transitionWithLease({ ...action, targets: [a, b] }, 'controller', 2), /lease lost/)
    assert.strictEqual((await store.read()).record.phase, 'releasing')
    await store.transitionWithLease({ ...action, targets: [a, b] }, 'controller', 1)
    assert.strictEqual((await store.read()).record.phase, 'open')
  })
  it('rejects complete when lease expires while waiting for membership lock', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
    const recovery = await require('../lib/writeFenceRecoveryGuard').inspectWriteFenceRecovery(store)
    assert.strictEqual(recovery.canBeginDrain, false)
    assert.deepStrictEqual(recovery.pendingRelease, [{ epoch: 1, generation: 'g', targets: [a, b] }])
    await assert.rejects(store.transitionWithLease({ type: 'begin', epoch: 2, generation: 'next' }, 'controller', 1), /pending release/)
    const acks = [a, b].map(member => ({ ...member, epoch: 1, generation: 'g', phase: 'resumed' }))
    const finish = { type: 'finishResume', epoch: 1, generation: 'g', acks }
    await assert.rejects(store.transitionWithLease({ ...finish, acks: [acks[0]] }, 'controller', 1), /evidence mismatch/)
    await assert.rejects(store.transitionWithLease(finish, 'controller', 2), /lease lost/)
    assert.strictEqual((await store.adapter.pendingRelease()).length, 1)
    await store.transitionWithLease(finish, 'controller', 1)
    assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
    assert.strictEqual((await require('../lib/writeFenceRecoveryGuard').inspectWriteFenceRecovery(store)).canBeginDrain, true)
    await db.query("UPDATE hackmd_write_fence SET phase='releasing', epoch=2, generation='g2' WHERE id=1")
    const blocker = await db.transaction()
    let pending
    try {
      await db.query('SELECT id FROM hackmd_write_fence_membership_lock WHERE id=1 FOR UPDATE', { transaction: blocker })
      pending = store.transitionWithLease({ type: 'complete', epoch: 2, generation: 'g2', targets: [a, b] }, 'controller', 1).then(() => null, err => err)
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%membership_lock%'")
        if (rows[0].n) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert(blocked)
      await db.query("UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()-interval '1 second' WHERE id=1")
    } finally { await blocker.rollback() }
    assert.match((await pending).message, /lease lost/)
    assert.strictEqual((await store.read()).record.phase, 'releasing')
  })
  it('rolls back complete when its database connection dies before commit', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const adapter = new WriteFencePostgresAdapter(db)
    const original = adapter.compareAndSwapWithLease.bind(adapter)
    await db.query("UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()+interval '1 minute' WHERE id=1")
    adapter.compareAndSwapWithLease = async (...args) => {
      assert(await original(...args))
      const transaction = args[4]
      const [rows] = await db.query('SELECT pg_backend_pid() AS pid', { transaction })
      const [killed] = await db.query('SELECT pg_terminate_backend(:pid) AS killed', { replacements: { pid: rows[0].pid } })
      assert(killed[0].killed)
      await db.query('SELECT 1', { transaction })
    }
    const store = new WriteFenceStore(adapter)
    await assert.rejects(store.transitionWithLease({ type: 'complete', epoch: 2, generation: 'g2', targets: [a, b] }, 'controller', 1))
    assert.strictEqual((await store.read()).record.phase, 'releasing')
    await new WriteFenceStore(new WriteFencePostgresAdapter(db)).transitionWithLease({ type: 'complete', epoch: 2, generation: 'g2', targets: [a, b] }, 'controller', 1)
    assert.strictEqual((await store.read()).record.phase, 'open')
  })
  it('revokes only the exact boot under a live controller lease', async () => {
    const { WriteFencePostgresWriter } = require('../lib/writeFencePostgresWriter')
    await assert.rejects(registry.revoke(a, 'controller', 2), /lease lost/)
    await assert.rejects(registry.revoke({ ...a, processBootID: 'wrong' }, 'controller', 1), /identity mismatch/)
    assert(await new WriteFencePostgresWriter(db, a).run(2, async () => true))
    await registry.revoke(a, 'controller', 1)
    await assert.rejects(new WriteFencePostgresWriter(db, a).run(2, async () => assert.fail('revoked writer')), /membership revoked/)
    await assert.rejects(registry.register(a), /retired Pod boot/)
    const [rows] = await db.query('SELECT targets, resumed FROM hackmd_write_fence_release_journal WHERE epoch=2')
    assert.deepStrictEqual(rows[0].targets, [a, b])
    assert.strictEqual(rows[0].resumed, false)
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
    const finish = { type: 'finishResume', epoch: 2, generation: 'g2', acks: [{ ...b, epoch: 2, generation: 'g2', phase: 'resumed' }] }
    await db.query("DELETE FROM hackmd_write_fence_retired_boots WHERE pod_uid='a'")
    await assert.rejects(store.transitionWithLease(finish, 'controller', 1), /missing retirement evidence/)
    await db.query("INSERT INTO hackmd_write_fence_retired_boots (pod_uid,boot_id) VALUES ('a','boot-a')")
    await assert.rejects(store.transitionWithLease({ ...finish, acks: [] }, 'controller', 1), /evidence mismatch/)
    await store.transitionWithLease(finish, 'controller', 1)
    assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
    const [closed] = await db.query('SELECT targets, resumed FROM hackmd_write_fence_release_journal WHERE epoch=2')
    assert.deepStrictEqual(closed[0].targets, [a, b])
    assert.strictEqual(closed[0].resumed, true)
  })
  it('blocks new boots during pending release and permits all-retired completion', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
    await db.query("UPDATE hackmd_write_fence SET epoch=3, phase='releasing', generation='g3' WHERE id=1")
    await store.transitionWithLease({ type: 'complete', epoch: 3, generation: 'g3', targets: [b] }, 'controller', 1)
    const replacement = { ...b, processBootID: 'new' }
    await registry.register(b)
    await assert.rejects(registry.register(replacement), /admission requires completed release/)
    await registry.revoke(b, 'controller', 1)
    await assert.rejects(registry.register(replacement), /admission requires completed release/)
    await store.transitionWithLease({ type: 'finishResume', epoch: 3, generation: 'g3', acks: [] }, 'controller', 1)
    await registry.register(replacement)
    assert.deepStrictEqual(await registry.list(), [replacement])
  })
  it('recovers a committed release after real lease takeover with no surviving boots', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const { WriteFenceLease } = require('../lib/writeFenceLease')
    const { WriteFencePostgresLeaseAdapter } = require('../lib/writeFencePostgresLeaseAdapter')
    const { WriteFenceLeaseSession } = require('../lib/writeFenceLeaseSession')
    const { WriteFenceControlSession } = require('../lib/writeFenceControlSession')
    const { WriteFenceDurableController } = require('../lib/writeFenceDurableController')
    const oldStore = new WriteFenceStore(new WriteFencePostgresAdapter(db))
    const targets = await registry.list()
    await db.query("UPDATE hackmd_write_fence SET epoch=4, phase='releasing', generation='g4' WHERE id=1")
    await oldStore.transitionWithLease({ type: 'complete', epoch: 4, generation: 'g4', targets }, 'controller', 1)
    await registry.revoke(targets[0], 'controller', 1)
    await db.query("UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()-interval '1 second' WHERE id=1")
    const other = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, { logging: false })
    try {
      const store = new WriteFenceStore(new WriteFencePostgresAdapter(other))
      const session = new WriteFenceLeaseSession(new WriteFenceLease(new WriteFencePostgresLeaseAdapter(other)), 'takeover', 30000)
      const { WriteFenceLeaseHeartbeat } = require('../lib/writeFenceLeaseHeartbeat')
      const heartbeat = new WriteFenceLeaseHeartbeat(session, 10000, () => control.failClosed())
      const control = new WriteFenceControlSession(session, store, heartbeat)
      const start = control.start.bind(control)
      control.start = async () => {
        await start()
        assert(session.status().token > 1)
        await assert.rejects(oldStore.transitionWithLease({ type: 'finishResume', epoch: 4, generation: 'g4', acks: [] }, 'controller', 1), /lease lost/)
      }
      const controller = new WriteFenceDurableController(control, [], new WriteFencePostgresMembership(other))
      assert.strictEqual((await controller.recoverPendingRelease()).phase, 'resumed')
      assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
      assert.strictEqual((await store.read()).record.epoch, 4)
      await control.close()
    } finally { await other.close() }
  })
  it('replays resume after takeover without repeating an already resumed local operation', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const { WriteFenceLease } = require('../lib/writeFenceLease')
    const { WriteFencePostgresLeaseAdapter } = require('../lib/writeFencePostgresLeaseAdapter')
    const { WriteFenceLeaseSession } = require('../lib/writeFenceLeaseSession')
    const { WriteFenceControlSession } = require('../lib/writeFenceControlSession')
    const { WriteFenceLeaseHeartbeat } = require('../lib/writeFenceLeaseHeartbeat')
    const { WriteFenceDurableController } = require('../lib/writeFenceDurableController')
    const { WriteFenceParticipant } = require('../lib/writeFenceParticipant')
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(db))
    const lease = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db))
    const token = await lease.acquire('old-partial', 30000)
    const targets = [{ podUID: 'partial-a', processBootID: 'a' }, { podUID: 'partial-b', processBootID: 'b' }]
    for (const target of targets) await registry.register(target)
    await db.query("UPDATE hackmd_write_fence SET epoch=5, phase='releasing', generation='g5' WHERE id=1")
    const calls = [0, 0]
    const nodes = targets.map((target, i) => {
      const runtime = { drain () {}, beginDrain () {}, status () {}, prepareResume: () => ({ phase: 'frozen', generation: 'g5', activeWrites: 0, persistenceErrors: 0, unresolvedErrors: [] }) }
      const participant = new WriteFenceParticipant(runtime, target, store, async () => { calls[i]++; return { phase: 'resumed' } })
      participant.started = true
      return { ...target, runtime: participant }
    })
    for (const node of nodes) await node.runtime.confirmReleasing('g5', 5)
    await store.transitionWithLease({ type: 'complete', epoch: 5, generation: 'g5', targets }, 'old-partial', token)
    await nodes[0].runtime.resume('g5', 5)
    assert.deepStrictEqual(calls, [1, 0])
    await db.query("UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()-interval '1 second' WHERE id=1")
    const other = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, { logging: false })
    const session = new WriteFenceLeaseSession(new WriteFenceLease(new WriteFencePostgresLeaseAdapter(other)), 'new-partial', 30000)
    const heartbeat = new WriteFenceLeaseHeartbeat(session, 10000, () => control.failClosed())
    const control = new WriteFenceControlSession(session, new WriteFenceStore(new WriteFencePostgresAdapter(other)), heartbeat)
    try {
      const controller = new WriteFenceDurableController(control, nodes, new WriteFencePostgresMembership(other))
      const result = await controller.recoverPendingRelease()
      assert.strictEqual(result.acks.length, 2)
      assert.deepStrictEqual(calls, [1, 1])
      assert(session.status().token > token)
      assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
      await control.close()
    } finally { heartbeat.stop(); await other.close() }
  })
  it('reconciles committed complete and finish when their success responses are lost', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const { WriteFenceLease } = require('../lib/writeFenceLease')
    const { WriteFencePostgresLeaseAdapter } = require('../lib/writeFencePostgresLeaseAdapter')
    const { inspectWriteFenceRecovery } = require('../lib/writeFenceRecoveryGuard')
    const adapter = new WriteFencePostgresAdapter(db)
    const store = new WriteFenceStore(adapter)
    const lease = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db))
    const token = await lease.acquire('lost-response', 30000)
    const targets = await registry.list()
    await db.query("UPDATE hackmd_write_fence SET epoch=6, phase='releasing', generation='g6' WHERE id=1")
    const complete = adapter.compareAndSwapComplete.bind(adapter)
    adapter.compareAndSwapComplete = async (...args) => {
      assert(await complete(...args))
      throw new Error('injected lost complete response after commit')
    }
    await assert.rejects(store.transitionWithLease({ type: 'complete', epoch: 6, generation: 'g6', targets }, 'lost-response', token), /lost complete response/)
    const other = new Sequelize(process.env.HACKMD_TEST_SESSION_POSTGRES_URL, { logging: false })
    try {
      const fresh = new WriteFenceStore(new WriteFencePostgresAdapter(other))
      const recovery = await inspectWriteFenceRecovery(fresh)
      assert.strictEqual(recovery.phase, 'open')
      assert.strictEqual(recovery.canBeginDrain, false)
      assert.deepStrictEqual(recovery.pendingRelease, [{ epoch: 6, generation: 'g6', targets }])
      await db.query("UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()-interval '1 second' WHERE id=1")
      const nextLease = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(other))
      const nextToken = await nextLease.acquire('recover-response', 30000)
      const acks = targets.map(target => ({ ...target, epoch: 6, generation: 'g6', phase: 'resumed' }))
      const finish = fresh.adapter.finishRelease.bind(fresh.adapter)
      fresh.adapter.finishRelease = async (...args) => {
        await finish(...args)
        throw new Error('injected lost finish response after commit')
      }
      await assert.rejects(fresh.transitionWithLease({ type: 'finishResume', epoch: 6, generation: 'g6', acks }, 'recover-response', nextToken), /lost finish response/)
      const observed = await inspectWriteFenceRecovery(store)
      assert.strictEqual(observed.canBeginDrain, true)
      assert.strictEqual(observed.epoch, 6)
      assert.strictEqual((await adapter.pendingRelease()).length, 0)
      await nextLease.release('recover-response', nextToken)
    } finally { await other.close() }
  })
  it('rolls back resume completion when its connection dies before commit', async () => {
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const { WriteFenceLease } = require('../lib/writeFenceLease')
    const { WriteFencePostgresLeaseAdapter } = require('../lib/writeFencePostgresLeaseAdapter')
    const adapter = new WriteFencePostgresAdapter(db)
    const store = new WriteFenceStore(adapter)
    const lease = new WriteFenceLease(new WriteFencePostgresLeaseAdapter(db))
    const token = await lease.acquire('finish-fault', 30000)
    const targets = await registry.list()
    await db.query("UPDATE hackmd_write_fence SET epoch=7, phase='releasing', generation='g7' WHERE id=1")
    await store.transitionWithLease({ type: 'complete', epoch: 7, generation: 'g7', targets }, 'finish-fault', token)
    const before = await store.read()
    const finish = { type: 'finishResume', epoch: 7, generation: 'g7', acks: targets.map(target => ({ ...target, epoch: 7, generation: 'g7', phase: 'resumed' })) }
    const original = adapter.compareAndSwapWithLease.bind(adapter)
    adapter.compareAndSwapWithLease = async (...args) => {
      assert(await original(...args))
      const transaction = args[4]
      const [rows] = await db.query('SELECT pg_backend_pid() AS pid', { transaction })
      const [killed] = await db.query('SELECT pg_terminate_backend(:pid) AS killed', { replacements: { pid: rows[0].pid } })
      assert(killed[0].killed)
      return true
    }
    await assert.rejects(store.transitionWithLease(finish, 'finish-fault', token))
    assert.deepStrictEqual(await store.read(), before)
    assert.strictEqual((await adapter.pendingRelease()).length, 1)
    adapter.compareAndSwapWithLease = original
    await store.transitionWithLease(finish, 'finish-fault', token)
    assert.strictEqual((await adapter.pendingRelease()).length, 0)
    await lease.release('finish-fault', token)
  })
})
