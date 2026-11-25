/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const { EventEmitter } = require('events')
const mock = require('mock-require')
const sinon = require('sinon')
const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
const { WriteFenceStore } = require('../lib/writeFenceStore')
const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')

const describePostgres = process.env.HACKMD_TEST_POSTGRES_URL ? describe : describe.skip

describePostgres('revision PostgreSQL integration (isolated database only)', function () {
  this.timeout(Number(process.env.HACKMD_TEST_SUITE_TIMEOUT_MS || 15000))
  let sequelize
  let Note
  let Revision

  before(async () => {
    // sync({ force: true }) drops tables. Never run against a shared DB.
    const url = new URL(process.env.HACKMD_TEST_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_revision_test') {
      throw new Error('PostgreSQL integration requires localhost/hackmd_revision_test (disposable DB)')
    }
    sequelize = new Sequelize(process.env.HACKMD_TEST_POSTGRES_URL, { logging: false, pool: { max: 5, min: 0 } })
    sequelize.stripNullByte = value => String(value).split(String.fromCharCode(0)).join('')
    sequelize.processData = (value, fallback, parse) => value == null ? fallback : (parse ? parse(value) : value)
    Note = sequelize.define('Note', {
      id: { type: Sequelize.UUID, primaryKey: true },
      content: Sequelize.TEXT,
      authorship: Sequelize.JSON,
      lastchangeAt: Sequelize.DATE,
      savedAt: Sequelize.DATE
    })
    Revision = require('../lib/models/revision')(sequelize, Sequelize)
    Revision.associate({ Note })
    await sequelize.sync({ force: true })
  })

  after(async () => {
    if (sequelize) await sequelize.close()
  })

  it('persists forced revision through exact drain scope while ordinary writer is denied', async () => {
    const { createDrainScope } = require('../lib/writeFenceDrainScope')
    const { WriteFencePostgresWriter } = require('../lib/writeFencePostgresWriter')
    await sequelize.query("CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text); INSERT INTO hackmd_write_fence VALUES (1,1,2,'draining','scope-g') ON CONFLICT (id) DO UPDATE SET epoch=2,phase='draining',generation='scope-g'")
    await sequelize.query("CREATE TABLE IF NOT EXISTS hackmd_write_fence_members (pod_uid text PRIMARY KEY, boot_id text NOT NULL); INSERT INTO hackmd_write_fence_members VALUES ('scope-pod','scope-boot') ON CONFLICT DO NOTHING")
    const writer = new WriteFencePostgresWriter(sequelize, { podUID: 'scope-pod', processBootID: 'scope-boot' })
    const scope = createDrainScope(writer, 2, 'scope-g', () => true)
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(sequelize)), sequelize)
    Revision.setWriterFence(runtime)
    const note = await Note.create({ id: '77777777-7777-4777-8777-777777777777', content: 'drain content', authorship: [] })
    const save = options => new Promise((resolve, reject) => Revision.saveNoteRevision(note, (err, result) => err ? reject(err) : resolve(result), options))
    try {
      await assert.rejects(save({}), /not verified/)
      await save({ drainRun: scope.run })
      await scope.finish()
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
      await assert.rejects(save({ drainRun: scope.run }), /inactive/)
    } finally {
      scope.revoke()
      Revision.setWriterFence(null)
      await Revision.destroy({ where: { noteId: note.id } })
      await note.destroy()
    }
  })

  it('drains real PostgreSQL note and revision writes through production participant', async () => {
    const { WriteDrainGate } = require('../lib/writeDrainGate')
    const { createWriteDrainRuntime } = require('../lib/writeDrainRuntime')
    const { createProductionParticipant } = require('../lib/writeFenceParticipantFactory')
    mock('../lib/models', { Revision })
    const { SaveRevisionJob } = mock.reRequire('../lib/realtime/realtimeSaveRevisionJob')
    mock.stop('../lib/models')
    delete require.cache[require.resolve('../lib/realtime/realtimeSaveRevisionJob')]
    const identity = { podUID: 'scope-pod', processBootID: 'scope-boot' }
    await sequelize.query("UPDATE hackmd_write_fence SET epoch=3,phase='open',generation=NULL WHERE id=1")
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(sequelize))
    const writer = new WriteFenceWriterRuntime(store, sequelize, identity)
    await writer.verify()
    const note = await Note.create({ id: '66666666-6666-4666-8666-666666666666', content: 'before', authorship: [] })
    const gate = new WriteDrainGate()
    let dirty = true
    let stopping = false
    const revisionJob = new SaveRevisionJob({})
    Revision.setWriterFence(writer)
    const runtime = createWriteDrainRuntime({
      updateDirtyNoteJob: {
        waitForInFlight: async () => {},
        flushDirtyNotes: async run => {
          await run(tx => note.update({ content: 'after', lastchangeAt: new Date() }, { transaction: tx }))
          dirty = false
        },
        getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: Number(dirty) })
      },
      saveRevisionJob: revisionJob
    }, gate)
    const participant = createProductionParticipant(runtime, store, identity, writer, () => stopping)
    try {
      await sequelize.query("UPDATE hackmd_write_fence SET epoch=4,phase='draining',generation='joint' WHERE id=1")
      const ack = await participant.drain('joint', 4)
      assert.strictEqual(ack.phase, 'frozen')
      assert.strictEqual((await note.reload()).content, 'after')
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
      assert.strictEqual(writer.status().phase, 'blocked')
      await sequelize.query("UPDATE hackmd_write_fence SET phase='frozen' WHERE id=1")
      await participant.prepareResume('joint', 4)
      await sequelize.query("UPDATE hackmd_write_fence SET phase='releasing' WHERE id=1")
      await participant.confirmReleasing('joint', 4)
      await sequelize.query("UPDATE hackmd_write_fence SET phase='open',generation=NULL WHERE id=1")
      stopping = true
      await assert.rejects(participant.resume('joint', 4), /stopping/)
      assert.strictEqual(gate.status().phase, 'frozen')
    } finally {
      revisionJob.stop()
      Revision.setWriterFence(null)
      await Revision.destroy({ where: { noteId: note.id } })
      await note.destroy()
    }
  })

  it('flushes actual realtime dirty note, history and author through a production scope', async () => {
    const { WriteDrainGate } = require('../lib/writeDrainGate')
    const { createWriteDrainRuntime } = require('../lib/writeDrainRuntime')
    const { createProductionParticipant } = require('../lib/writeFenceParticipantFactory')
    const User = sequelize.define('DrainUser', { id: { type: Sequelize.UUID, primaryKey: true }, history: Sequelize.TEXT })
    const Author = sequelize.define('DrainAuthor', { noteId: Sequelize.UUID, userId: Sequelize.UUID, color: Sequelize.STRING }, { indexes: [{ unique: true, fields: ['noteId', 'userId'] }] })
    await User.sync()
    await Author.sync()
    await sequelize.query("UPDATE hackmd_write_fence SET epoch=5,phase='open',generation=NULL WHERE id=1")
    const identity = { podUID: 'scope-pod', processBootID: 'scope-boot' }
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(sequelize))
    const writer = new WriteFenceWriterRuntime(store, sequelize, identity)
    await writer.verify()
    const user = await User.create({ id: '55555555-5555-4555-8555-555555555555', history: '[]' })
    const note = await Note.create({ id: '44444444-4444-4444-8444-444444444444', content: 'before', authorship: [] })
    const gate = new WriteDrainGate()
    Note.parseNoteTitle = doc => doc
    Note.parseNoteInfo = doc => ({ title: doc, tags: [] })
    const models = { sequelize, Note, Revision, User, Author }
    mock('../lib/models', models)
    mock('../lib/writeDrain', { writeDrainGate: gate })
    mock('../lib/writeFenceProduction', { getRuntime: () => writer })
    const history = mock.reRequire('../lib/history')
    const realtime = mock.reRequire('../lib/realtime/realtime')
    // Reload the job as well, to bind it to this isolated model registry.
    const { SaveRevisionJob } = mock.reRequire('../lib/realtime/realtimeSaveRevisionJob')
    realtime.saveRevisionJob.stop()
    realtime.saveRevisionJob = new SaveRevisionJob(realtime)
    realtime.updateDirtyNoteJob.stop()
    realtime.emitCheck = () => {}
    history.setWriterFence(writer)
    Revision.setWriterFence(writer)
    Note.updateAuthorshipByOperation = (operation, userId, authorship) => authorship
    const live = { id: note.id, alias: 'joint-note', authors: {}, authorship: [], tempUsers: {}, server: { document: 'after', isDirty: true } }
    realtime.getNotePool()[note.id] = live
    const socket = { id: 'joint-socket', noteId: note.id, request: { user: { logged_in: true, id: user.id } } }
    realtime.users[socket.id] = { color: 'red' }
    try {
      await sequelize.query("UPDATE hackmd_write_fence SET epoch=6,phase='draining',generation='real-joint' WHERE id=1")
      // Local admission remains open briefly after the durable epoch changes.
      // The admitted OT callback must retain the rejected Author intent.
      gate.runSync(() => realtime.operationCallback(socket, ['after']))
      await gate.waitForIdle()
      assert(gate.status().unresolvedErrors.includes('author:' + note.id + ':' + user.id))
      assert.strictEqual(await Author.count({ where: { noteId: note.id } }), 0)
      const participant = createProductionParticipant(createWriteDrainRuntime(realtime, gate), store, identity, writer, () => false)
      const ack = await participant.drain('real-joint', 6)
      assert.strictEqual(ack.phase, 'frozen')
      assert.strictEqual((await note.reload()).content, 'after')
      assert.strictEqual(JSON.parse((await user.reload()).history)[0].id, 'joint-note')
      assert.strictEqual(await Author.count({ where: { noteId: note.id } }), 1)
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
      assert.strictEqual(live.server.isDirty, false)
    } finally {
      realtime.terminate()
      realtime.saveRevisionJob.stop()
      history.setWriterFence(null)
      Revision.setWriterFence(null)
      mock.stop('../lib/models')
      mock.stop('../lib/writeDrain')
      mock.stop('../lib/writeFenceProduction')
      for (const name of ['../lib/history', '../lib/realtime/realtime', '../lib/realtime/realtimeSaveRevisionJob', '../lib/realtime/realtimeUpdateDirtyNoteJob']) delete require.cache[require.resolve(name)]
      await Revision.destroy({ where: { noteId: note.id } })
      await note.destroy()
    }
  })

  it('waits for every revision task even when one fails early', async () => {
    const originalFind = Note.findAll
    const originalSave = Revision.saveNoteRevision
    let finish
    let settled = false
    Note.findAll = async () => [{ id: 'fail' }, { id: 'slow' }]
    Revision.saveNoteRevision = (note, callback) => {
      if (note.id === 'fail') callback(new Error('early failure'))
      else finish = callback
    }
    try {
      const batch = new Promise(resolve => Revision.saveAllNotesRevision(err => { settled = true; resolve(err) }, { force: true }))
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(settled, false)
      finish(null, {})
      assert.match((await batch).message, /early failure/)
    } finally {
      Note.findAll = originalFind
      Revision.saveNoteRevision = originalSave
    }
  })

  it('keeps the durable fence locked while revision waits on Note', async () => {
    await sequelize.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await sequelize.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 0, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=0, phase='open', generation=NULL")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(sequelize)), sequelize)
    await runtime.verify()
    Revision.setWriterFence(runtime)
    const note = await Note.create({ id: '88888888-8888-4888-8888-888888888888', content: 'one', authorship: [] })
    const holder = await sequelize.transaction()
    let save
    let transition
    try {
      await Note.findByPk(note.id, { transaction: holder, lock: holder.LOCK.UPDATE })
      save = new Promise(resolve => Revision.saveNoteRevision(note, err => resolve(err)))
      const countBlocked = async () => {
        const [rows] = await sequelize.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")
        return rows[0].n
      }
      let waiting = false
      for (let i = 0; i < 50; i++) {
        if (await countBlocked() >= 1) { waiting = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(waiting, 'revision must wait on Note lock')
      transition = sequelize.query("UPDATE hackmd_write_fence SET epoch=1, phase='draining', generation='g1' WHERE id=1")
      let bothBlocked = false
      for (let i = 0; i < 50; i++) {
        if (await countBlocked() >= 2) { bothBlocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert(bothBlocked, 'controller must wait for revision fence lock')
    } finally {
      if (!holder.finished) await holder.commit()
      if (save) assert.strictEqual(await save, null)
      if (transition) await transition
      Revision.setWriterFence(null)
    }
    assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
    Revision.setWriterFence(runtime)
    try {
      const rejected = await new Promise(resolve => Revision.saveNoteRevision(note, err => resolve(err)))
      assert.match(String(rejected), /fence closed or epoch changed/)
    } finally {
      Revision.setWriterFence(null)
    }
  })

  it('rolls back revision insert when savedAt update fails', async () => {
    const note = await Note.create({ id: '11111111-1111-4111-8111-111111111111', content: 'one', authorship: [] })
    const error = new Error('intentional savedAt failure')
    const hook = () => { throw error }
    Note.addHook('beforeUpdate', 'testFailSavedAt', hook)
    try {
      const result = await new Promise(resolve => Revision.saveNoteRevision(note, err => resolve(err)))
      assert(result)
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 0)
    } finally {
      Note.removeHook('beforeUpdate', 'testFailSavedAt')
    }
  })

  it('waits for a real PostgreSQL FOR UPDATE lock', async () => {
    const note = await Note.create({ id: '33333333-3333-4333-8333-333333333333', content: 'locked', authorship: [] })
    const holder = await sequelize.transaction()
    try {
      await Note.findByPk(note.id, { transaction: holder, lock: holder.LOCK.UPDATE })
      let finished = false
      const save = new Promise((resolve, reject) => Revision.saveNoteRevision(note, err => {
        finished = true
        if (err) reject(err)
        else resolve()
      }))
      // PostgreSQL's pg_stat_activity confirms the second transaction is
      // waiting on a lock, rather than relying only on a short timer.
      let blocked = false
      for (let i = 0; i < 40; i++) {
        const [rows] = await sequelize.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()")
        if (rows[0].waiting > 0) {
          blocked = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.strictEqual(blocked, true, 'revision transaction did not wait for row lock')
      assert.strictEqual(finished, false)
      await holder.commit()
      await save
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
    } finally {
      if (!holder.finished) await holder.rollback()
    }
  })

  it('rolls back and releases row lock when diff worker times out', async () => {
    const note = await Note.create({ id: '44444444-4444-4444-8444-444444444444', content: 'before', authorship: [] })
    await new Promise((resolve, reject) => Revision.saveNoteRevision(note, err => err ? reject(err) : resolve()))
    await note.update({ content: 'after' })
    const worker = new EventEmitter()
    const state = { sent: false }
    let killed = false
    worker.send = () => { state.sent = true }
    worker.kill = () => { killed = true }
    const revisionPath = require.resolve('../lib/models/revision')
    const cached = require.cache[revisionPath]
    const isolated = new Sequelize(process.env.HACKMD_TEST_POSTGRES_URL, { logging: false, pool: { max: 3, min: 0 } })
    isolated.stripNullByte = sequelize.stripNullByte
    isolated.processData = sequelize.processData
    isolated.define('Note', {
      id: { type: Sequelize.UUID, primaryKey: true },
      content: Sequelize.TEXT,
      authorship: Sequelize.JSON,
      lastchangeAt: Sequelize.DATE,
      savedAt: Sequelize.DATE
    })
    let clock
    try {
      mock('child_process', { fork: () => worker })
      delete require.cache[revisionPath]
      const IsolatedRevision = require('../lib/models/revision')(isolated, Sequelize)
      await isolated.authenticate()
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const pending = new Promise(resolve => IsolatedRevision.saveNoteRevision(note, err => resolve(err)))
      for (let i = 0; i < 200 && !state.sent; i++) {
        await new Promise(resolve => setImmediate(resolve))
      }
      assert(state.sent, 'diff worker was not invoked')
      clock.tick(30000)
      clock.restore()
      clock = null
      assert.match(String(await pending), /dmp worker timed out/)
      assert(killed)
      assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
      const competing = await sequelize.transaction()
      try {
        await Note.findByPk(note.id, { transaction: competing, lock: competing.LOCK.UPDATE })
        await competing.commit()
      } finally {
        if (!competing.finished) await competing.rollback()
      }
    } finally {
      if (clock) clock.restore()
      mock.stop('child_process')
      delete require.cache[revisionPath]
      if (cached) require.cache[revisionPath] = cached
      await isolated.close()
    }
  })

  it('allocates strictly increasing revision times and reconstructs every saved version', async () => {
    const note = await Note.create({ id: require('crypto').randomUUID(), content: 'initial', authorship: [] })
    const save = () => Revision.saveNoteRevisionAsync(note)
    const initial = await save()
    // Simulate a clock moving backwards relative to the latest stored revision.
    const future = new Date(Date.now() + 60000)
    // Sequelize instance updates ignore the read-only createdAt attribute.
    await sequelize.query('UPDATE "Revisions" SET "createdAt" = :future WHERE id = :id', {
      replacements: { future, id: initial.id }
    })
    await initial.reload()
    assert.strictEqual(initial.createdAt.getTime(), future.getTime())
    const contents = ['initial', '中文 😀', '', 'final']
    const times = [future.getTime()]
    for (const content of contents.slice(1)) {
      await note.update({ content })
      const revision = await save()
      const time = revision.createdAt.getTime()
      assert(time > times[times.length - 1])
      times.push(time)
    }
    for (let i = 0; i < times.length; i++) {
      const result = await new Promise((resolve, reject) => Revision.getPatchedNoteRevisionByTime(note, times[i], (err, value) => err ? reject(err) : resolve(value)))
      assert.strictEqual(result.content, contents[i])
    }
  })

  it('preserves SQL NULL separately from literal null and empty content', async () => {
    const note = await Note.create({ id: require('crypto').randomUUID(), content: 'initial', authorship: [] })
    const initial = await Revision.saveNoteRevisionAsync(note)
    await note.update({ content: 'null' })
    const literal = await Revision.saveNoteRevisionAsync(note)
    assert.strictEqual((await initial.reload()).getDataValue('content'), null)
    assert.strictEqual(literal.getDataValue('content'), 'null')
    await note.update({ content: '' })
    const empty = await Revision.saveNoteRevisionAsync(note)
    assert.strictEqual((await literal.reload()).getDataValue('content'), null)
    assert.strictEqual(empty.getDataValue('content'), '')
    for (const [revision, expected] of [[initial, 'initial'], [literal, 'null'], [empty, '']]) {
      const result = await new Promise((resolve, reject) => Revision.getPatchedNoteRevisionByTime(note, revision.createdAt, (err, value) => err ? reject(err) : resolve(value)))
      assert.strictEqual(result.content, expected)
    }
  })

  it('reconstructs revision history after a PostgreSQL dump and restore', async function () {
    const captureModule = process.env.HACKMD_TEST_CAPTURE_MODULE
    if (!captureModule) this.skip()
    this.timeout(60000)
    // Node 26 supports requiring this synchronous ESM module from CommonJS.
    const { capturePostgres } = require(captureModule)
    const { execFileSync } = require('child_process')
    const fs = require('fs')
    const path = require('path')
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'revision-restore-'))
    const source = new URL(process.env.HACKMD_TEST_POSTGRES_URL)
    const destination = new URL(source)
    destination.pathname = '/hackmd_revision_restore_' + require('crypto').randomBytes(8).toString('hex')
    const dump = path.join(dir, 'snapshot.dump')
    const restored = new Sequelize(destination.toString(), { logging: false })
    let created = false
    try {
      const contents = ['first', '中文 😀', '', 'last']
      const note = await Note.create({ id: require('crypto').randomUUID(), content: contents[0], authorship: [] })
      const times = []
      for (const [i, content] of contents.entries()) {
        await note.update({ content, authorship: content ? [[null, 0, content.length, i + 1]] : [] })
        const revision = await Revision.saveNoteRevisionAsync(note)
        times.push(revision.createdAt.getTime())
      }
      const expected = await Revision.findAll({ where: { noteId: note.id }, order: [['createdAt', 'ASC']] })
      await capturePostgres({ output: dump, connection: source.toString() })
      await sequelize.query('CREATE DATABASE ' + destination.pathname.slice(1))
      created = true
      execFileSync('pg_restore', ['--exit-on-error', '--no-owner', '--dbname', destination.toString(), dump])
      restored.processData = sequelize.processData
      restored.stripNullByte = sequelize.stripNullByte
      const RestoredNote = restored.define('Note', Note.rawAttributes)
      const RestoredRevision = require('../lib/models/revision')(restored, Sequelize)
      RestoredRevision.associate({ Note: RestoredNote })
      const restoredNote = await RestoredNote.findByPk(note.id)
      assert.strictEqual(restoredNote.content, contents[contents.length - 1])
      assert.deepStrictEqual(restoredNote.authorship, note.authorship)
      const rows = await RestoredRevision.findAll({ where: { noteId: note.id }, order: [['createdAt', 'ASC']] })
      assert.strictEqual(rows.length, contents.length)
      for (const [i, row] of rows.entries()) {
        assert.strictEqual(row.createdAt.getTime(), times[i])
        assert.strictEqual(row.length, contents[i].length)
        assert.deepStrictEqual(row.authorship, expected[i].authorship)
        const result = await new Promise((resolve, reject) => RestoredRevision.getPatchedNoteRevisionByTime(restoredNote, times[i], (err, value) => err ? reject(err) : resolve(value)))
        assert.strictEqual(result.content, contents[i])
        assert.deepStrictEqual(result.authorship, expected[i].authorship)
      }
    } finally {
      await restored.close()
      try {
        if (created) await sequelize.query('DROP DATABASE ' + destination.pathname.slice(1))
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('serializes concurrent saves and leaves a valid revision chain', async () => {
    const note = await Note.create({ id: '22222222-2222-4222-8222-222222222222', content: 'one', authorship: [] })
    const save = () => new Promise((resolve, reject) => Revision.saveNoteRevision(note, (err, result) => {
      if (err) reject(err)
      else resolve(result)
    }))
    await Promise.all([save(), save()])
    assert.strictEqual(await Revision.count({ where: { noteId: note.id } }), 1)
    const saved = await Note.findByPk(note.id)
    assert(saved.savedAt)
  })
})
