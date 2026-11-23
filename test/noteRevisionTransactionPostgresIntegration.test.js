/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const fs = require('fs')
const os = require('os')
const path = require('path')
const config = require('../lib/config')
const mock = require('mock-require')

const describePostgres = process.env.HACKMD_TEST_POSTGRES_URL ? describe : describe.skip

describePostgres('Note.afterCreate parent transaction PostgreSQL integration (disposable database only)', function () {
  this.timeout(15000)
  let db
  let Note
  let Revision
  let docsPath

  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_POSTGRES_URL)
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/hackmd_revision_test') {
      throw new Error('requires localhost/hackmd_revision_test disposable database')
    }
    docsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'hackmd-alias-fence-'))
    mock('../lib/config', Object.assign({}, config, { docsPath }))
    db = new Sequelize(process.env.HACKMD_TEST_POSTGRES_URL, { logging: false, pool: { max: 5, min: 0 } })
    db.stripNullByte = value => String(value).split(String.fromCharCode(0)).join('')
    db.processData = (value, fallback, parse) => value == null ? fallback : (parse ? parse(value) : value)
    Note = require('../lib/models/note')(db, Sequelize)
    Revision = require('../lib/models/revision')(db, Sequelize)
    Note.associate({ User: db.define('User', { id: { type: Sequelize.UUID, primaryKey: true } }), Revision, Author: db.define('Author', { id: { type: Sequelize.UUID, primaryKey: true } }) })
    Revision.associate({ Note })
    await db.sync({ force: true })
  })

  after(async () => {
    if (db) await db.close()
    mock.stopAll()
    if (docsPath) fs.rmSync(docsPath, { recursive: true, force: true })
  })

  async function seedAlias (id, alias) {
    await Note.create({ id, alias, content: '# old' })
    const file = path.join(docsPath, alias + '.md')
    fs.writeFileSync(file, '# updated')
    const future = new Date(Date.now() + 60000)
    fs.utimesSync(file, future, future)
  }

  it('rejects alias sync before mutations when persistent fence denies the transaction', async () => {
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    await seedAlias(id, 'fenced-alias')
    const count = await Revision.count({ where: { noteId: id } })
    Note.setWriterFence({
      verifyTransaction: async () => { throw new Error('fence closed') },
      run: async () => { throw new Error('fence closed') }
    })
    try {
      await assert.rejects(Note.parseNoteIdAsync('fenced-alias'), /fence closed/)
      assert.strictEqual((await Note.findByPk(id)).content, '# old')
      assert.strictEqual(await Revision.count({ where: { noteId: id } }), count)
    } finally {
      Note.setWriterFence(null)
    }
  })

  it('rolls back alias content and revision when authorship update fails', async () => {
    const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    await seedAlias(id, 'rollback-alias')
    const count = await Revision.count({ where: { noteId: id } })
    const fail = note => { if (note.changed('authorship')) throw new Error('authorship failed') }
    Note.addHook('beforeUpdate', 'aliasAuthorshipFailure', fail)
    try {
      await assert.rejects(Note.parseNoteIdAsync('rollback-alias'), /authorship failed/)
      assert.strictEqual((await Note.findByPk(id)).content, '# old')
      assert.strictEqual(await Revision.count({ where: { noteId: id } }), count)
    } finally {
      Note.removeHook('beforeUpdate', 'aliasAuthorshipFailure')
    }
  })

  it('commits an alias sync with a new revision', async () => {
    const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    await seedAlias(id, 'commit-alias')
    const before = await Revision.count({ where: { noteId: id } })
    assert.strictEqual(await Note.parseNoteIdAsync('commit-alias'), id)
    assert.strictEqual((await Note.findByPk(id)).content, '# updated')
    assert.strictEqual(await Revision.count({ where: { noteId: id } }), before + 1)
  })

  it('serializes concurrent alias syncs on the Note row lock', async () => {
    const id = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    await seedAlias(id, 'concurrent-alias')
    const before = await Revision.count({ where: { noteId: id } })
    const ids = await Promise.all([
      Note.parseNoteIdAsync('concurrent-alias'),
      Note.parseNoteIdAsync('concurrent-alias')
    ])
    assert.deepStrictEqual(ids, [id, id])
    assert.strictEqual((await Note.findByPk(id)).content, '# updated')
    assert.strictEqual(await Revision.count({ where: { noteId: id } }), before + 1)
  })

  it('blocks alias auto-create when the durable writer runtime is unverified', async () => {
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const alias = 'new-fenced-alias'
    fs.writeFileSync(path.join(docsPath, alias + '.md'), '# new')
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    Note.setWriterFence(runtime)
    try {
      await assert.rejects(Note.parseNoteIdAsync(alias), /writer fence not verified/)
      assert.strictEqual(await Note.count({ where: { alias } }), 0)
    } finally {
      Note.setWriterFence(null)
    }
  })

  it('serializes an admitted alias sync against the controller fence update', async () => {
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await db.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 0, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=0, phase='open', generation=NULL")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    const id = '99999999-9999-4999-8999-999999999999'
    await seedAlias(id, 'runtime-alias')
    let release
    let entered
    const started = new Promise(resolve => { entered = resolve })
    const waiting = new Promise(resolve => { release = resolve })
    Note.addHook('beforeUpdate', 'holdAliasRuntime', async (note, options) => {
      if (note.id === id && note.changed('content')) {
        assert(options.transaction)
        entered()
        await waiting
      }
    })
    Note.setWriterFence(runtime)
    let syncing
    let transition
    try {
      syncing = Note.parseNoteIdAsync('runtime-alias')
      await started
      transition = db.query("UPDATE hackmd_write_fence SET epoch=1, phase='draining', generation='g1' WHERE id=1")
      let blocked = false
      for (let i = 0; i < 50; i++) {
        const [rows] = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")
        if (rows[0].n >= 1) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      // The controller's UPDATE must wait for the writer's FOR SHARE lock.
      assert(blocked, 'controller fence transition must wait for alias sync')
      release()
      assert.strictEqual(await syncing, id)
      await transition
      assert.strictEqual((await Note.findByPk(id)).content, '# updated')
      const [fence] = await db.query('SELECT epoch, phase FROM hackmd_write_fence WHERE id=1')
      assert.strictEqual(Number(fence[0].epoch), 1)
      assert.strictEqual(fence[0].phase, 'draining')
    } finally {
      release()
      if (syncing) await syncing.catch(() => {})
      if (transition) await transition.catch(() => {})
      Note.removeHook('beforeUpdate', 'holdAliasRuntime')
      Note.setWriterFence(null)
    }
  })

  it('creates a new alias Note and Revision under a verified writer runtime', async () => {
    const { WriteFenceWriterRuntime } = require('../lib/writeFenceWriterRuntime')
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    await db.query("UPDATE hackmd_write_fence SET revision=revision+1, epoch=2, phase='open', generation=NULL WHERE id=1")
    const runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(db)), db)
    await runtime.verify()
    const alias = 'new-open-alias'
    fs.writeFileSync(path.join(docsPath, alias + '.md'), '# new open')
    Note.setWriterFence(runtime)
    try {
      const id = await Note.parseNoteIdAsync(alias)
      assert(id)
      assert.strictEqual((await Note.findByPk(id)).content, '# new open')
      assert.strictEqual(await Revision.count({ where: { noteId: id } }), 1)
    } finally {
      Note.setWriterFence(null)
    }
  })

  it('rejects both alias sync and alias auto-create during local drain', async () => {
    const { writeDrainGate } = require('../lib/writeDrain')
    const id = '12121212-1212-4212-8212-121212121212'
    await seedAlias(id, 'draining-alias')
    const before = await Revision.count({ where: { noteId: id } })
    const freshAlias = 'draining-new-alias'
    fs.writeFileSync(path.join(docsPath, freshAlias + '.md'), '# fresh')
    writeDrainGate.begin('alias-drain-test')
    try {
      await assert.rejects(Note.parseNoteIdAsync('draining-alias'), /write drain active/)
      await assert.rejects(Note.parseNoteIdAsync(freshAlias), /write drain active/)
      assert.strictEqual((await Note.findByPk(id)).content, '# old')
      assert.strictEqual(await Revision.count({ where: { noteId: id } }), before)
      assert.strictEqual(await Note.count({ where: { alias: freshAlias } }), 0)
      assert.strictEqual(writeDrainGate.status().activeWrites, 0)
    } finally {
      writeDrainGate.resume('alias-drain-test')
    }
  })

  it('tracks an admitted alias sync until its transaction finishes', async () => {
    const { writeDrainGate } = require('../lib/writeDrain')
    const id = '13131313-1313-4313-8313-131313131313'
    await seedAlias(id, 'inflight-alias')
    let entered
    let release
    const started = new Promise(resolve => { entered = resolve })
    const waiting = new Promise(resolve => { release = resolve })
    Note.addHook('beforeUpdate', 'holdLocalAlias', async note => {
      if (note.id === id && note.changed('content')) {
        entered()
        await waiting
      }
    })
    let pending
    try {
      pending = Note.parseNoteIdAsync('inflight-alias')
      await started
      writeDrainGate.begin('alias-inflight-test')
      assert.strictEqual(writeDrainGate.status().activeWrites, 1)
      assert.throws(() => writeDrainGate.freeze('alias-inflight-test'), /not safely drained/)
      release()
      assert.strictEqual(await pending, id)
      await writeDrainGate.waitForIdle()
      assert.strictEqual(writeDrainGate.freeze('alias-inflight-test').phase, 'frozen')
    } finally {
      release()
      if (pending) await pending.catch(() => {})
      Note.removeHook('beforeUpdate', 'holdLocalAlias')
      if (writeDrainGate.status().phase !== 'resumed') writeDrainGate.resume('alias-inflight-test')
    }
  })

  it('commits Note and afterCreate Revision in the same parent transaction', async () => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    await db.transaction(async transaction => {
      await Note.create({ id, content: '# created' }, { transaction })
      assert.strictEqual(await Note.count({ where: { id }, transaction }), 1)
      assert.strictEqual(await Revision.count({ where: { noteId: id }, transaction }), 1)
    })
    assert.strictEqual(await Note.count({ where: { id } }), 1)
    assert.strictEqual(await Revision.count({ where: { noteId: id } }), 1)
  })

  it('rolls back both Note and afterCreate Revision when parent fails', async () => {
    const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await assert.rejects(db.transaction(async transaction => {
      await Note.create({ id, content: '# rollback' }, { transaction })
      assert.strictEqual(await Revision.count({ where: { noteId: id }, transaction }), 1)
      throw new Error('rollback parent')
    }), /rollback parent/)
    assert.strictEqual(await Note.count({ where: { id } }), 0)
    assert.strictEqual(await Revision.count({ where: { noteId: id } }), 0)
  })
})
