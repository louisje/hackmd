/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const Sequelize = require('sequelize')
const { randomUUID } = require('crypto')
const { recoverNote, revokeBoot } = require('../../lib/writeFenceOperator')
const { WriteFencePostgresMembership } = require('../../lib/writeFencePostgresMembership')
const { NoteAuthority } = require('../../lib/realtime/noteAuthority')
const { NoteOperationJournal } = require('../../lib/realtime/noteOperationJournal')
const url = process.env.HACKMD_TEST_RECOVERY_POSTGRES_URL
;(url ? describe : describe.skip)('PostgreSQL crash recovery operator', function () {
  this.timeout(30000)
  let db, models, a, b, note, op, evidence
  before(async () => {
    const parsed = new URL(url)
    assert.equal(parsed.hostname, '127.0.0.1')
    assert.equal(parsed.pathname, '/hackmd_recovery_test')
    db = new Sequelize(url, { logging: false })
    models = require('../../lib/initModels')(db)
    await db.sync()
    for (const name of ['20261124120000-write-fence-base-postgres', '20261124130000-write-fence-membership-postgres', '20261124140000-write-fence-release-journal', '20261126100000-realtime-note-authority', '20261126110000-realtime-peer-certificates', '20261126120000-realtime-operation-journal', '20261126130000-write-fence-drain-barrier', '20261126140000-realtime-peer-rotation', '20261202100000-peer-rotation-container-id']) {
      await require('../../lib/migrations/' + name).up({ sequelize: db })
    }
  })
  after(async () => { if (db) await db.close() })
  beforeEach(async () => {
    await db.query("UPDATE hackmd_write_fence_lease SET owner=NULL, expires_at=NULL WHERE id=1")
    a = { podUID: randomUUID(), processBootID: randomUUID() }
    b = { podUID: randomUUID(), processBootID: randomUUID() }
    const registry = new WriteFencePostgresMembership(db)
    await registry.register(a, { peerFingerprint: require('crypto').randomBytes(32).toString('hex').match(/../g).join(':').toUpperCase() })
    await registry.register(b, { peerFingerprint: require('crypto').randomBytes(32).toString('hex').match(/../g).join(':').toUpperCase() })
    note = await models.Note.create({ content: 'BASE', authorship: [], permission: 'freely' })
    const authority = new NoteAuthority(db, a)
    await authority.acquire(note.id, 0)
    op = randomUUID()
    await new NoteOperationJournal(db, authority).append({ noteId: note.id, generation: '1', epoch: 0, operationId: op, baseRevision: 0, appliedRevision: 1, operation: [4, '-X'], receiptPrincipal: 'session:test' })
    evidence = { ...a, noteId: note.id, generation: '1', epoch: 0, ownerTerminated: true, persistenceReviewed: true, replacement: b }
  })
  const recover = () => recoverNote({ db, owner: 'recovery-test', evidence, ttlMs: 1000, intervalMs: 200 })
  const retire = () => revokeBoot({ db, owner: 'retire-test', evidence, ttlMs: 1000, intervalMs: 200 })
  it('rejects unreviewed evidence and live previous boot', async () => {
    await assert.rejects(recoverNote({ db, owner: 'test', evidence: { ...evidence, persistenceReviewed: false } }), /evidence/)
    await assert.rejects(recover(), /still registered/)
  })
  it('rejects a competing controller lease', async () => {
    await retire()
    await db.query("UPDATE hackmd_write_fence_lease SET owner='other', expires_at=clock_timestamp()+interval '1 minute' WHERE id=1")
    await assert.rejects(recover(), /lease unavailable/)
  })
  it('rejects general recovery during an active rotation', async () => {
    await retire()
    const { NotePeerRotation } = require('../../lib/realtime/notePeerRotation')
    const c = { podUID: randomUUID(), processBootID: randomUUID() }
    await new WriteFencePostgresMembership(db).register(c, { peerFingerprint: require('crypto').randomBytes(32).toString('hex').match(/../g).join(':').toUpperCase() })
    assert.equal(await new NotePeerRotation(db).reserve(b, [c.podUID]), true)
    try { await assert.rejects(recover(), /active rotation reservation/) } finally {
      await db.query('DELETE FROM hackmd_realtime_peer_rotation')
    }
  })
  it('rejects missing replacement certificate binding', async () => {
    await retire()
    await db.query('DELETE FROM hackmd_realtime_peer_certificates WHERE pod_uid=:podUID', { replacements: b })
    await assert.rejects(recover(), /certificate binding missing/)
  })
  it('rolls back replay and authority on persistence failure', async () => {
    await retire()
    await db.query("CREATE FUNCTION reject_recovery() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected recovery failure'; END $$")
    await db.query('CREATE TRIGGER reject_recovery BEFORE UPDATE ON "Notes" FOR EACH ROW EXECUTE FUNCTION reject_recovery()')
    try {
      await assert.rejects(recover(), /injected recovery failure/)
      assert.equal((await note.reload()).content, 'BASE')
      const [rows] = await db.query('SELECT generation FROM hackmd_realtime_note_authority WHERE note_id=:id', { replacements: { id: note.id } })
      assert.equal(String(rows[0].generation), '1')
      const [checkpoints] = await db.query('SELECT revision FROM hackmd_realtime_operation_checkpoint WHERE note_id=:id', { replacements: { id: note.id } })
      assert.equal(checkpoints.length, 0)
    } finally {
      await db.query('DROP TRIGGER reject_recovery ON "Notes"; DROP FUNCTION reject_recovery()')
    }
  })
  it('replays exactly once and transfers authority after retirement', async () => {
    await retire()
    const result = await recover()
    assert.equal(result.generation, '2')
    assert.equal((await note.reload()).content, 'BASE-X')
    assert.deepEqual(await new NoteAuthority(db, b).resolveOwner(note.id, 0), { ...b, generation: '2' })
    const journal = new NoteOperationJournal(db, new NoteAuthority(db, b))
    const retry = { noteId: note.id, generation: '2', epoch: 0, operationId: op, baseRevision: 0, originalOperation: [4, '-X'], receiptPrincipal: 'session:test' }
    assert.deepEqual(await journal.lookupReceipt(retry), { generation: '1', revision: 1 })
    await assert.rejects(journal.lookupReceipt({ ...retry, receiptPrincipal: 'session:other' }), /conflicts/)
    const [receipts] = await db.query('SELECT operation_id FROM hackmd_realtime_operation_journal WHERE note_id=:id', { replacements: { id: note.id } })
    assert.equal(receipts.length, 1)

    await assert.rejects(recover(), /changed/)
    assert.equal((await note.reload()).content, 'BASE-X')
  })
})
