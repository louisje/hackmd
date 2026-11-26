/* eslint-env mocha */
'use strict'

const assert = require('assert').strict
const Sequelize = require('sequelize')
const { NoteAuthority } = require('../../lib/realtime/noteAuthority')
const migration = require('../../lib/migrations/20261126100000-realtime-note-authority')
const url = process.env.HACKMD_TEST_POSTGRES_URL

;(url ? describe : describe.skip)('Note authority PostgreSQL integration', function () {
  let db, a, b
  const note = '26000000-0000-4000-8000-000000000026'
  const schema = 'note_authority_test_' + process.pid
  before(async () => {
    db = new Sequelize(url, { logging: false, dialectOptions: { options: '-c search_path=' + schema } })
    await db.query('CREATE SCHEMA ' + schema)
    await db.query('CREATE TABLE hackmd_write_fence (id int PRIMARY KEY, epoch bigint, phase text, generation text)')
    await db.query("INSERT INTO hackmd_write_fence VALUES (1, 7, 'open', NULL)")
    await db.query('CREATE TABLE hackmd_write_fence_members (pod_uid text PRIMARY KEY, boot_id text)')
    await db.query("INSERT INTO hackmd_write_fence_members VALUES ('a','a1'),('b','b1')")
    await db.query('CREATE TABLE hackmd_write_fence_retired_boots (pod_uid text, boot_id text, retired_at timestamptz DEFAULT clock_timestamp(), PRIMARY KEY (pod_uid, boot_id))')
    await migration.up({ sequelize: db })
    a = new NoteAuthority(db, { podUID: 'a', processBootID: 'a1' })
    b = new NoteAuthority(db, { podUID: 'b', processBootID: 'b1' })
  })
  after(async () => {
    if (db) {
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
      await db.close()
    }
  })
  it('binds certificates uniquely to live boots and rejects reuse', async () => {
    await require('../../lib/migrations/20261126110000-realtime-peer-certificates').up({ sequelize: db })
    const { NotePeerCertificates } = require('../../lib/realtime/notePeerCertificates')
    const ca = new NotePeerCertificates(db, a.identity)
    const cb = new NotePeerCertificates(db, b.identity)
    const fingerprint = Array(32).fill('AA').join(':')
    const other = Array(32).fill('BB').join(':')
    await ca.register(fingerprint, 7)
    await ca.register(fingerprint, 7)
    await assert.rejects(cb.register(fingerprint, 7), /already bound/)
    await assert.rejects(ca.register(other, 7), /already bound/)
    await cb.register(other, 7)
    assert.equal(await ca.resolve(b.identity, 7), other)
    await db.query("DELETE FROM hackmd_write_fence_members WHERE pod_uid='b'")
    try {
      await assert.rejects(ca.resolve(b.identity, 7), /unavailable/)
      await assert.rejects(cb.register(other, 7), /membership revoked/)
    } finally {
      await db.query("INSERT INTO hackmd_write_fence_members VALUES ('b','b1')")
    }
    await db.query("UPDATE hackmd_write_fence SET phase='frozen'")
    try { await assert.rejects(ca.resolve(b.identity, 7), /fence closed/) } finally { await db.query("UPDATE hackmd_write_fence SET phase='open'") }
  })
  it('commits journal entries once and rejects invalid authority, gaps and rollback', async () => {
    await require('../../lib/migrations/20261126120000-realtime-operation-journal').up({ sequelize: db })
    const { NoteOperationJournal } = require('../../lib/realtime/noteOperationJournal')
    const noteId = '26000000-0000-4000-8000-000000000030'
    const generation = await a.acquire(noteId, 7)
    const journal = new NoteOperationJournal(db, a)
    const entry = { noteId, generation, epoch: 7, operationId: '26000000-0000-4000-8000-000000000031', baseRevision: 0, appliedRevision: 1, operation: [4, '-A'], receiptPrincipal: 'session:test-a' }
    assert.equal(await journal.append(entry), 1)
    await assert.rejects(a.release(noteId, generation, 7), /pending journal replay/)
    await assert.rejects(journal.append(entry), /already committed/)
    const receipt = { ...entry, originalOperation: entry.operation }
    assert.deepEqual(await journal.lookupReceipt(receipt), { generation, revision: 1 })
    await assert.rejects(journal.lookupReceipt({ ...receipt, receiptPrincipal: 'session:test-b' }), /conflicts/)
    await assert.rejects(journal.lookupReceipt({ ...receipt, receiptPrincipal: null }), /conflicts/)
    await assert.rejects(journal.lookupReceipt({ ...receipt, originalOperation: [4, '-X'] }), /conflicts/)
    await assert.rejects(journal.lookupReceipt({ ...receipt, authorId: '26000000-0000-4000-8000-000000000099' }), /conflicts/)
    assert.equal(await journal.lookupReceipt({ ...receipt, operationId: '26000000-0000-4000-8000-000000000098' }), null)
    const next = { ...entry, operationId: '26000000-0000-4000-8000-000000000032', appliedRevision: 2, operation: [4, '-B', 2] }
    await assert.rejects(journal.append({ ...next, appliedRevision: 3 }), /discontinuity/)
    await assert.rejects(journal.append({ ...next, epoch: 6 }))
    await assert.rejects(new NoteOperationJournal(db, b).append(next), /authority lost/)
    await db.query("CREATE FUNCTION reject_journal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected journal rollback'; END $$")
    await db.query('CREATE TRIGGER reject_journal BEFORE INSERT ON hackmd_realtime_operation_journal FOR EACH ROW EXECUTE FUNCTION reject_journal()')
    await assert.rejects(journal.append(next), /injected journal rollback/)
    await db.query('DROP TRIGGER reject_journal ON hackmd_realtime_operation_journal')
    assert.equal(await journal.append(next), 2)
    const [rows] = await db.query('SELECT operation FROM hackmd_realtime_operation_journal WHERE note_id=:noteId ORDER BY applied_revision', { replacements: { noteId } })
    assert.deepEqual(rows.map(row => row.operation), [entry.operation, next.operation])
  })
  it('atomically checkpoints Note payload and rejects regression or uncommitted revisions', async () => {
    const { NoteOperationJournal } = require('../../lib/realtime/noteOperationJournal')
    const noteId = '26000000-0000-4000-8000-000000000030'
    const journal = new NoteOperationJournal(db, a)
    const checkpoint = { noteId, generation: '1', epoch: 7, revision: 2 }
    await db.query('CREATE TABLE checkpoint_fixture (content text, authorship jsonb)')
    await db.query("INSERT INTO checkpoint_fixture VALUES ('BASE','[]')")
    const persist = transaction => db.query("UPDATE checkpoint_fixture SET content='BASE-B-A', authorship='[[0,8]]'", { transaction })
    await assert.rejects(journal.persistCheckpoint(checkpoint, async transaction => {
      await persist(transaction)
      throw new Error('injected checkpoint rollback')
    }), /injected checkpoint rollback/)
    const [before] = await db.query('SELECT * FROM checkpoint_fixture')
    assert.equal(before[0].content, 'BASE')
    const [empty] = await db.query('SELECT * FROM hackmd_realtime_operation_checkpoint')
    assert.equal(empty.length, 0)
    const replay = { ...checkpoint,
      load: async transaction => (await db.query('SELECT * FROM checkpoint_fixture FOR UPDATE', { transaction }))[0][0],
      updateAuthorship: (op, id, authors) => authors.concat([[0, op.length]]),
      persist: async (result, transaction) => {
        await db.query('UPDATE checkpoint_fixture SET content=:content, authorship=CAST(:authorship AS jsonb)', { replacements: { content: result.content, authorship: JSON.stringify(result.authorship) }, transaction })
      } }
    await assert.rejects(journal.replayOwned({ ...replay,
      persist: async (result, transaction) => {
        await replay.persist(result, transaction)
        throw new Error('replay rollback')
      } }), /replay rollback/)
    assert.equal((await db.query('SELECT content FROM checkpoint_fixture'))[0][0].content, 'BASE')
    assert.equal((await journal.replayOwned(replay)).content, 'BASE-B-A')
    assert.equal((await journal.replayOwned({ ...replay, persist: () => { throw new Error('unexpected repeat') } })).revision, 2)
    await journal.persistCheckpoint(checkpoint, persist)
    await a.writer.run(7, transaction => journal.verifyCheckpoint(noteId, '1', 2, transaction))
    await assert.rejects(a.writer.run(7, transaction => journal.verifyCheckpoint(noteId, '1', 1, transaction)), /not converged/)
    const [after] = await db.query('SELECT * FROM checkpoint_fixture')
    assert.equal(after[0].content, 'BASE-B-A')
    assert.deepEqual(after[0].authorship, [[0, 8]])
    const [rows] = await db.query('SELECT revision FROM hackmd_realtime_operation_checkpoint')
    assert.equal(String(rows[0].revision), '2')
    await assert.rejects(journal.persistCheckpoint({ ...checkpoint, revision: 1 }, persist), /outside committed range/)
    await assert.rejects(journal.persistCheckpoint({ ...checkpoint, revision: 3 }, persist), /outside committed range/)
  })
  it('serializes competing owners, preserves generations and rejects stale writes', async () => {
    assert.equal(await a.resolveOwner(note, 7), null)
    const result = await Promise.all([a.acquire(note, 7), b.acquire(note, 7)])
    assert.deepEqual(result.slice().sort(), ['1', null])
    const [winner, loser] = result[0] ? [a, b] : [b, a]
    assert.equal(await winner.acquire(note, 7), '1')
    assert.deepEqual(await loser.resolveOwner(note, 7), { ...winner.identity, generation: '1' })
    await db.transaction(t => winner.verifyTransaction(note, '1', 7, t))
    await assert.rejects(db.transaction(t => loser.verifyTransaction(note, '1', 7, t)), /authority lost/)
    await winner.release(note, '1', 7)
    assert.equal(await loser.resolveOwner(note, 7), null)
    assert.equal(await loser.acquire(note, 7), '2')
    await assert.rejects(winner.release(note, '1', 7), /authority lost/)
    await db.query("UPDATE hackmd_write_fence SET phase='frozen'")
    await assert.rejects(loser.acquire(note, 7), /fence closed/)
    await assert.rejects(winner.resolveOwner(note, 7), /fence closed/)
    await assert.rejects(db.transaction(t => loser.verifyTransaction(note, '2', 7, t)), /fence closed/)
    await db.query("UPDATE hackmd_write_fence SET phase='open'")
    await db.query('DELETE FROM hackmd_write_fence_members WHERE pod_uid=:pod', { replacements: { pod: loser.identity.podUID } })
    await assert.rejects(db.transaction(t => loser.verifyTransaction(note, '2', 7, t)), /membership revoked/)
    assert.equal(await winner.acquire(note, 7), null)
    await assert.rejects(winner.resolveOwner(note, 7), /owner not registered/)
    const previous = { ...loser.identity, generation: '2', persistenceReviewed: true }
    await assert.rejects(winner.recoverRetired(note, previous, 7), /not retired/)
    await db.query('INSERT INTO hackmd_write_fence_retired_boots VALUES (:podUID,:processBootID)', { replacements: loser.identity })
    await assert.rejects(winner.recoverRetired(note, { ...previous, persistenceReviewed: false }, 7), /reviewed/)
    await db.query("INSERT INTO hackmd_realtime_operation_journal (note_id,generation,epoch,operation_id,base_revision,applied_revision,original_operation,operation,authorship_timestamp) VALUES (:note,2,7,'26000000-0000-4000-8000-000000000077',0,1,'[4,\"-R\"]','[4,\"-R\"]',123)", { replacements: { note } })
    await db.query('CREATE TABLE recovery_fixture (content text, authorship jsonb)')
    await db.query("INSERT INTO recovery_fixture VALUES ('BASE','[]')")
    await assert.rejects(winner.recoverRetired(note, previous, 7), /pending journal replay/)
    const replay = {
      load: async transaction => (await db.query('SELECT * FROM recovery_fixture FOR UPDATE', { transaction }))[0][0],
      updateAuthorship: (op, id, authors) => authors,
      persist: (result, transaction) => db.query('UPDATE recovery_fixture SET content=:content', { replacements: { content: result.content }, transaction })
    }
    await assert.rejects(winner.recoverRetired(note, previous, 7, { ...replay,
      persist: async (result, transaction) => {
        await replay.persist(result, transaction)
        throw new Error('recovery rollback')
      } }), /recovery rollback/)
    assert.equal((await db.query('SELECT content FROM recovery_fixture'))[0][0].content, 'BASE')
    const { createDrainScope } = require('../../lib/writeFenceDrainScope')
    await db.query("UPDATE hackmd_write_fence SET phase='draining', generation='drain-recovery'")
    const scope = createDrainScope(winner.writer, 7, 'drain-recovery', () => true)
    try {
      await assert.rejects(winner.recoverRetired(note, previous, 7, replay), /fence closed/)
      const recover = () => winner.recoverRetiredDuringDrain(note, previous, 7, 'drain-recovery', scope.run, replay)
      const third = new NoteAuthority(db, { podUID: 'c', processBootID: 'c1' })
      await db.query("INSERT INTO hackmd_write_fence_members VALUES ('c','c1')")
      const otherScope = createDrainScope(third.writer, 7, 'drain-recovery', () => true)
      const { recoverPendingRetiredNotesDuringDrain } = require('../../lib/realtime/noteRecovery')
      const models = { Note: {
        findByPk: async (id, { transaction }) => {
          const payload = await replay.load(transaction)
          return { ...payload, update: (result, { transaction }) => replay.persist(result, transaction) }
        },
        updateAuthorshipByOperation: replay.updateAuthorship,
        parseNoteTitle: content => content
      } }
      try {
        const counts = await Promise.all([winner, third].map((authority, i) => recoverPendingRetiredNotesDuringDrain({ authority, models, scope: i ? otherScope : scope })))
        assert.ok(counts.reduce((a, b) => a + b, 0) >= 1)
        await otherScope.finish()
      } finally {
        otherScope.revoke()
        await db.query("DELETE FROM hackmd_write_fence_members WHERE pod_uid='c'")
      }
      assert.equal((await recover()).revision, 1)
      assert.equal((await db.query('SELECT content FROM recovery_fixture'))[0][0].content, 'BASE-R')
      const [owners] = await db.query('SELECT generation,pod_uid,boot_id FROM hackmd_realtime_note_authority WHERE note_id=:note', { replacements: { note } })
      assert.deepEqual(owners[0], { generation: '2', pod_uid: loser.identity.podUID, boot_id: loser.identity.processBootID })
      await scope.finish()
      await assert.rejects(recover(), /scope inactive/)
    } finally {
      scope.revoke()
      await db.query("UPDATE hackmd_write_fence SET phase='open', generation=NULL")
    }
    assert.equal(await winner.recoverRetired(note, previous, 7, replay), '3')
    assert.equal((await db.query('SELECT content FROM recovery_fixture'))[0][0].content, 'BASE-R')
    assert.deepEqual(await winner.resolveOwner(note, 7), { ...winner.identity, generation: '3' })
    await assert.rejects(winner.recoverRetired(note, previous, 7), /changed/)
    await db.transaction(t => winner.verifyTransaction(note, '3', 7, t))
  })
  it('holds authority until the admitted transaction commits', async () => {
    const other = '26000000-0000-4000-8000-000000000027'
    const [members] = await db.query('SELECT pod_uid FROM hackmd_write_fence_members')
    const owner = members[0].pod_uid === 'a' ? a : b
    const generation = await owner.acquire(other, 7)
    let entered, unblock
    const ready = new Promise(resolve => { entered = resolve })
    const barrier = new Promise(resolve => { unblock = resolve })
    const writing = db.transaction(async t => {
      await owner.verifyTransaction(other, generation, 7, t)
      entered()
      await barrier
    })
    await ready
    let released = false
    const release = owner.release(other, generation, 7).then(() => { released = true })
    try {
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(released, false)
    } finally {
      unblock()
      await Promise.all([writing, release])
    }
    assert.equal(await owner.acquire(other, 7), '2')
    await assert.rejects(db.transaction(t => owner.verifyTransaction(other, generation, 7, t)), /authority lost/)
  })
  it('clears restored owners only through atomic offline recovery', async () => {
    const { coldRecover } = require('../../lib/writeFenceOperator')
    await db.query('ALTER TABLE hackmd_write_fence ADD COLUMN revision bigint NOT NULL DEFAULT 1')
    await require('../../lib/migrations/20261124130000-write-fence-membership-postgres').up({ sequelize: db })
    await require('../../lib/migrations/20261124140000-write-fence-release-journal').up({ sequelize: db })
    await db.query('CREATE TABLE hackmd_write_fence_lease (id smallint PRIMARY KEY, owner text, token bigint NOT NULL, expires_at timestamptz)')
    await db.query('INSERT INTO hackmd_write_fence_lease VALUES (1,NULL,0,NULL)')
    await db.query("UPDATE hackmd_write_fence SET phase='failed', generation='restore-test'")
    const [members] = await db.query('SELECT pod_uid AS "podUID", boot_id AS "processBootID" FROM hackmd_write_fence_members')
    const options = { db, owner: 'offline-test', evidence: { epoch: 7, generation: 'restore-test', members, allWritersStopped: true, persistenceReviewed: true, abandonCapture: true } }
    const [before] = await db.query('SELECT * FROM hackmd_realtime_note_authority ORDER BY note_id')
    await db.query("CREATE FUNCTION reject_open() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.phase='open' THEN RAISE EXCEPTION 'injected rollback'; END IF; RETURN NEW; END $$")
    await db.query('CREATE TRIGGER reject_open BEFORE UPDATE ON hackmd_write_fence FOR EACH ROW EXECUTE FUNCTION reject_open()')
    await assert.rejects(coldRecover(options), /injected rollback/)
    const [unchanged] = await db.query('SELECT * FROM hackmd_realtime_note_authority ORDER BY note_id')
    assert.deepEqual(unchanged, before)
    await db.query('DROP TRIGGER reject_open ON hackmd_write_fence')
    await db.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp()')
    assert.equal((await coldRecover(options)).epoch, 8)
    const [after] = await db.query('SELECT * FROM hackmd_realtime_note_authority ORDER BY note_id')
    assert.deepEqual(after, before.map(row => ({ ...row, pod_uid: null, boot_id: null })))
  })
})
