/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { X509Certificate } = require('crypto')
const { createAuthorizedParticipantServer, resolveRemoteParticipants, createRemoteDurableController } = require('../lib/writeFenceTransportFactory')

describe('participant HTTPS transport', function () {
  this.timeout(60000)
  let dir, tls, server, origin, lease, calls, activeToken, db, schema, adapter
  const identity = { podUID: 'pod-a', processBootID: 'boot-a' }
  const makeClient = async (target = identity, credentials = tls.client) => (await resolveRemoteParticipants({
    members: [target],
    resolveOrigin: async () => origin,
    tls: credentials,
    getLease: () => lease,
    timeoutMs: 2000
  }))[0].runtime

  before(async () => {
    if (process.env.HACKMD_TEST_POSTGRES_URL) {
      const Sequelize = require('sequelize')
      const { WriteFencePostgresLeaseAdapter } = require('../lib/writeFencePostgresLeaseAdapter')
      schema = 'fence_https_' + process.pid
      db = new Sequelize(process.env.HACKMD_TEST_POSTGRES_URL, { logging: false })
      await db.query('CREATE SCHEMA ' + schema)
      await db.query('CREATE TABLE ' + schema + '.hackmd_write_fence_lease (id smallint PRIMARY KEY, owner text, token bigint NOT NULL, expires_at timestamptz)')
      await db.query('INSERT INTO ' + schema + '.hackmd_write_fence_lease VALUES (1, NULL, 0, NULL)')
      adapter = new WriteFencePostgresLeaseAdapter(new Sequelize(process.env.HACKMD_TEST_POSTGRES_URL, { logging: false, dialectOptions: { options: '-c search_path=' + schema } }))
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fence-tls-'))
    const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=test-ca', '-days', '1')
    tls = {}
    for (const name of ['server', 'client', 'other']) {
      run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=' + name)
      fs.writeFileSync(path.join(dir, 'ext'), 'subjectAltName=IP:127.0.0.1,IP:::1' + (name === 'server' ? ',DNS:participant.fence.internal' : '') + '\n')
      run('x509', '-req', '-in', name + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', name + '.crt', '-days', '1', '-extfile', 'ext')
      tls[name] = { key: fs.readFileSync(path.join(dir, name + '.key')), cert: fs.readFileSync(path.join(dir, name + '.crt')), ca: fs.readFileSync(path.join(dir, 'ca.crt')) }
    }
  })

  beforeEach(async () => {
    calls = []
    activeToken = 1
    lease = { owner: 'controller-a', token: 1 }
    const participant = { ...identity }
    for (const type of ['drain', 'prepareResume', 'confirmReleasing', 'resume']) {
      participant[type] = async (generation, epoch) => { calls.push(type); return { ...identity, generation, epoch } }
    }
    server = createAuthorizedParticipantServer({
      participant,
      leaseAdapter: { authorize: async peer => peer.token === activeToken },
      tls: tls.server,
      controllerCertificates: new Map([[new X509Certificate(tls.client.cert).fingerprint256, 'controller-a']])
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = 'https://127.0.0.1:' + server.address().port
  })

  afterEach(async () => { if (server) await new Promise(resolve => server.close(resolve)) })
  after(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    if (adapter) await adapter.sequelize.close()
    if (db) {
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
      await db.close()
    }
  })

  it('verifies configured participant DNS identity independently of the Pod IP', async () => {
    const wrong = await makeClient(identity, { ...tls.client, participantServerName: 'wrong.fence.internal' })
    await assert.rejects(wrong.drain('g', 1), /Hostname/)
    assert.deepStrictEqual(calls, [])
    await assert.rejects(makeClient(identity, { ...tls.client, participantServerName: '*' }), /invalid participant TLS DNS identity/)
    const correct = await makeClient(identity, { ...tls.client, participantServerName: 'participant.fence.internal' })
    await correct.drain('g', 1)
    assert.deepStrictEqual(calls, ['drain'])
  })

  it('starts and closes the dedicated production listener', async () => {
    const { createListener } = require('../lib/writeFenceListener')
    let stopping = false
    const listener = createListener({
      config: { port: 0, host: '127.0.0.1', tls: tls.server, controllerCertificates: new Map([[new X509Certificate(tls.client.cert).fingerprint256, 'controller-a']]) },
      participant: { ...identity, drain: async (generation, epoch) => ({ ...identity, generation, epoch }) },
      leaseAdapter: { authorize: async () => true },
      isStopping: () => stopping,
      onError: err => { throw err }
    })
    try {
      const address = await listener.start()
      origin = 'https://127.0.0.1:' + address.port
      await (await makeClient()).drain('g', 1)
      stopping = true
      listener.close()
      await assert.rejects(listener.start(), /stopping/)
      await assert.rejects((await makeClient()).drain('g', 1))
    } finally { listener.close() }
  })

  it('reloads TLS and controller bindings without changing the participant boot', async () => {
    const { createListener } = require('../lib/writeFenceListener')
    const bindings = credentials => new Map([[new X509Certificate(credentials.cert).fingerprint256, 'controller-a']])
    const initial = { port: 0, host: '127.0.0.1', tls: tls.server, controllerCertificates: bindings(tls.client) }
    const rotated = { ...initial, tls: tls.client, controllerCertificates: bindings(tls.other) }
    const reloadErrors = []
    let next = { ...rotated, tls: { ...rotated.tls, key: tls.server.key } }
    const listener = createListener({
      config: initial,
      participant: { ...identity, drain: async (generation, epoch) => ({ ...identity, generation, epoch }) },
      leaseAdapter: { authorize: async () => true },
      isStopping: () => false,
      onError: err => { throw err },
      reloadConfig: () => next,
      onReloadError: err => reloadErrors.push(err)
    })
    try {
      const address = await listener.start()
      origin = 'https://127.0.0.1:' + address.port
      const oldController = await makeClient()
      await oldController.drain('g', 1)
      process.emit('SIGHUP')
      assert.strictEqual(reloadErrors.length, 1)
      await oldController.drain('g', 1)
      next = rotated
      process.emit('SIGHUP')
      await assert.rejects(oldController.drain('g', 1))
      const newController = await makeClient(identity, tls.other)
      await newController.drain('g', 1)
      assert.strictEqual(reloadErrors.length, 1)
    } finally { listener.close() }
  })

  it('binds controller participants to live lease status', async () => {
    const control = { start () {}, transition () {}, failClosed () {}, status: () => ({ phase: 'active', lease: { ...lease, phase: 'active' } }) }
    const controller = await createRemoteDurableController({ control, membership: { list: async () => [identity] }, discoverOrigins: async () => () => origin, tls: tls.client, timeoutMs: 2000 })
    await controller.drainParticipant(controller.participants[0], 'g', 1)
    control.status = () => ({ phase: 'lost' })
    await assert.rejects(controller.drainParticipant(controller.participants[0], 'g', 1), /inactive/)
    assert.deepStrictEqual(calls, ['drain'])
  })

  it('rejects expired PostgreSQL lease over real mTLS and accepts takeover', async function () {
    if (!adapter) this.skip()
    await new Promise(resolve => server.close(resolve))
    const participant = { ...identity, drain: async (generation, epoch) => { calls.push('drain'); return { ...identity, generation, epoch } } }
    server = createAuthorizedParticipantServer({ participant, leaseAdapter: adapter, tls: tls.server, controllerCertificates: new Map([[new X509Certificate(tls.client.cert).fingerprint256, 'controller-a']]) })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = 'https://127.0.0.1:' + server.address().port
    lease.token = await adapter.acquire(lease.owner, 30000)
    const client = await makeClient()
    await client.drain('g', 1)
    await db.query('UPDATE ' + schema + '.hackmd_write_fence_lease SET expires_at = clock_timestamp() WHERE id = 1')
    await assert.rejects(client.drain('g', 1), /409/)
    lease.token = await adapter.acquire(lease.owner, 30000)
    await client.drain('g', 1)
    assert.deepStrictEqual(calls, ['drain'])
    await adapter.release(lease.owner, lease.token)
    await assert.rejects(client.drain('g', 1), /409/)
  })

  it('completes durable multi-participant release and recovers partial resume over mTLS', async function () {
    if (!adapter) this.skip()
    const { WriteFenceStore } = require('../lib/writeFenceStore')
    const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')
    const { WriteFencePostgresMembership } = require('../lib/writeFencePostgresMembership')
    const { WriteFenceLease } = require('../lib/writeFenceLease')
    const { createWriteFenceControlRuntime } = require('../lib/writeFenceControlRuntime')
    const { WriteFenceParticipant } = require('../lib/writeFenceParticipant')
    const conn = adapter.sequelize
    await conn.query("CREATE TABLE hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text); INSERT INTO hackmd_write_fence VALUES (1,1,1,'open',NULL)")
    await require('../lib/migrations/20261124130000-write-fence-membership-postgres').up({ sequelize: conn })
    await require('../lib/migrations/20261124140000-write-fence-release-journal').up({ sequelize: conn })
    await require('../lib/migrations/20261126100000-realtime-note-authority').up({ sequelize: conn })
    const membership = new WriteFencePostgresMembership(conn)
    const store = new WriteFenceStore(new WriteFencePostgresAdapter(conn))
    const targets = [identity, { podUID: 'pod-b', processBootID: 'boot-b' }]
    const listeners = []
    const origins = new Map()
    const resumed = [0, 0]
    let replayRetired
    let holdResume = false
    let resumeEntered
    let releaseResume
    const controls = []
    const bindings = new Map([[new X509Certificate(tls.client.cert).fingerprint256, 'controller-a'], [new X509Certificate(tls.other.cert).fingerprint256, 'controller-b']])
    try {
      for (const [i, target] of targets.entries()) {
        await membership.register(target)
        const gate = generation => ({ phase: 'frozen', generation, activeWrites: 0, persistenceErrors: 0, unresolvedErrors: [] })
        const runtime = {
          beginDrain () {},
          status () {},
          prepareResume: gate,
          drain: async (generation, options) => {
            if (replayRetired && i === 0) await replayRetired(generation, options)
            return { gate: gate(generation), dirty: { activeDirtyNoteWrites: 0, pendingDirtyNotes: 0 }, revision: { activeRevisionWrites: 0, persistenceErrors: 0 } }
          }
        }
        const participant = new WriteFenceParticipant(runtime, target, store, async () => {
          if (i === 1 && holdResume) {
            await new Promise(resolve => {
              releaseResume = resolve
              resumeEntered()
            })
          }
          resumed[i]++
          return { phase: 'resumed' }
        })
        const listener = createAuthorizedParticipantServer({ participant, leaseAdapter: adapter, tls: tls.server, controllerCertificates: bindings })
        listeners.push(listener)
        await new Promise(resolve => listener.listen(i ? listeners[0].address().port : 0, i ? '::1' : '127.0.0.1', resolve))
        origins.set(target.podUID, 'https://' + (i ? '[::1]' : '127.0.0.1') + ':' + listener.address().port)
      }
      const make = async (owner, credentials) => {
        const control = createWriteFenceControlRuntime(new WriteFenceLease(adapter), store, owner, 30000, 10000)
        controls.push(control)
        return createRemoteDurableController({ control, membership, discoverOrigins: async () => target => origins.get(target.podUID), tls: credentials, timeoutMs: 3000 })
      }
      const first = await make('controller-a', tls.client)
      await first.start()
      const { generation, epoch } = await first.drain('network-generation')
      await first.beginRelease(generation, epoch)
      await first.confirmReleasing(generation, epoch)
      await first.completeRelease(generation, epoch)
      assert.strictEqual((await store.adapter.pendingRelease()).length, 1)
      await first.participants[0].runtime.resume(generation, epoch)
      assert.strictEqual(resumed.reduce((a, b) => a + b), 1)
      await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
      await assert.rejects(first.participants[1].runtime.resume(generation, epoch), /409/)
      first.control.failClosed()
      const second = await make('controller-b', tls.other)
      const result = await second.recoverPendingRelease()
      assert.strictEqual(result.acks.length, 2)
      assert.deepStrictEqual(resumed, [1, 1])
      assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
      await second.control.close()

      const retired = { podUID: 'retired-pod', processBootID: 'retired-boot' }
      const note = '26000000-0000-4000-8000-000000000047'
      const { NoteAuthority } = require('../lib/realtime/noteAuthority')
      const { createDrainScope } = require('../lib/writeFenceDrainScope')
      const { recoverPendingRetiredNotesDuringDrain } = require('../lib/realtime/noteRecovery')
      const { revokeBoot } = require('../lib/writeFenceOperator')
      const authority = new NoteAuthority(conn, targets[0])
      const previousEpoch = (await store.read()).record.epoch
      await require('../lib/migrations/20261126120000-realtime-operation-journal').up({ sequelize: conn })
      await membership.register(retired)
      await conn.query('INSERT INTO hackmd_realtime_note_authority VALUES (:note,1,:podUID,:processBootID)', { replacements: { note, ...retired } })
      await conn.query("INSERT INTO hackmd_realtime_operation_journal (note_id,generation,epoch,operation_id,base_revision,applied_revision,original_operation,operation,authorship_timestamp) VALUES (:note,1,:epoch,'26000000-0000-4000-8000-000000000077',0,1,'[4,\"-R\"]','[4,\"-R\"]',123)", { replacements: { note, epoch: previousEpoch } })
      await conn.query("CREATE TABLE recovery_fixture (content text, authorship jsonb); INSERT INTO recovery_fixture VALUES ('BASE','[]')")
      await revokeBoot({ db: conn, owner: 'controller-a', evidence: { ...retired, ownerTerminated: true, persistenceReviewed: true, epoch: previousEpoch } })
      const models = { Note: {
        findByPk: async (id, { transaction }) => {
          assert.strictEqual(id, note)
          const [rows] = await conn.query('SELECT * FROM recovery_fixture FOR UPDATE', { transaction })
          return { ...rows[0], update: (result, { transaction }) => conn.query('UPDATE recovery_fixture SET content=:content', { replacements: { content: result.content }, transaction }) }
        },
        updateAuthorshipByOperation: (op, id, authors) => authors,
        parseNoteTitle: content => content
      } }
      let replayed = 0
      replayRetired = async generation => {
        const scope = createDrainScope(authority.writer, previousEpoch + 1, generation, () => true)
        try {
          replayed += await recoverPendingRetiredNotesDuringDrain({ authority, models, scope })
          await scope.finish()
        } finally { scope.revoke() }
      }

      const recoveredEpoch = previousEpoch + 1
      const interruptedDrain = await make('controller-a', tls.client)
      const replacementBinding = new Map([[new X509Certificate(tls.other.cert).fingerprint256, 'controller-b']])
      for (const listener of listeners) listener.rotateCredentials(tls.server, replacementBinding)
      await interruptedDrain.start()
      await assert.rejects(interruptedDrain.drain('tls-reload-during-drain'), /distributed drain failed/)
      const stalled = (await store.read()).record
      assert.strictEqual(stalled.phase, 'draining')
      assert.strictEqual(stalled.epoch, recoveredEpoch)
      assert.strictEqual(stalled.generation, 'tls-reload-during-drain')
      await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')

      const takeover = await make('controller-b', tls.other)
      const recovered = await takeover.recoverFrozen()
      assert.strictEqual(recovered.epoch, stalled.epoch)
      assert.strictEqual(recovered.generation, stalled.generation)
      assert.strictEqual(recovered.phase, 'resumed')
      assert.deepStrictEqual(await membership.list(), targets)
      assert.strictEqual((await store.read()).record.phase, 'open')
      assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
      assert.deepStrictEqual(resumed, [2, 2])
      await takeover.control.close()
      assert.strictEqual(replayed, 1)
      assert.strictEqual((await conn.query('SELECT content FROM recovery_fixture'))[0][0].content, 'BASE-R')
      assert.deepStrictEqual((await conn.query('SELECT generation,revision FROM hackmd_realtime_operation_checkpoint WHERE note_id=:note', { replacements: { note } }))[0], [{ generation: '1', revision: '1' }])
      replayRetired = undefined
      // Keep the optional CLI cases independent of this seeded fixture.
      await conn.query('DELETE FROM hackmd_realtime_operation_journal WHERE note_id=:note; DELETE FROM hackmd_realtime_operation_checkpoint WHERE note_id=:note; DELETE FROM hackmd_realtime_note_authority WHERE note_id=:note', { replacements: { note } })

      // Restore both controller bindings and reset instrumentation for CLI cases.
      for (const listener of listeners) listener.rotateCredentials(tls.server, bindings)
      resumed.fill(1)

      // Exercise the actual CLI in a separate process against this PG schema
      // and a real HTTPS Kubernetes API fixture with two live targets.
      if (process.env.HACKMD_TEST_SNAPSHOT_CLI) {
        const https = require('https')
        const { execFile } = require('child_process')
        const { promisify } = require('util')
        const api = https.createServer(tls.server, (req, res) => {
          if (req.headers.authorization !== 'Bearer test-token') {
            res.writeHead(401).end()
            return
          }
          res.end(JSON.stringify({ metadata: { resourceVersion: '1' }, items: targets.map((target, i) => ({ metadata: { uid: target.podUID, namespace: 'test' }, status: { phase: 'Running', podIP: i ? '::1' : '127.0.0.1' } })) }))
        })
        await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
        try {
          const file = name => path.join(dir, name)
          const url = new URL(process.env.HACKMD_TEST_POSTGRES_URL)
          url.searchParams.set('options', '-c search_path=' + schema)
          fs.writeFileSync(file('db-url'), url.toString().replace(/\+/g, '%20'))
          fs.writeFileSync(file('token'), 'test-token')
          fs.writeFileSync(file('controller.json'), JSON.stringify({
            hackmdRoot: path.resolve(__dirname, '..'),
            databaseUrlFile: file('db-url'),
            owner: 'controller-a',
            participantServerName: 'participant.fence.internal',
            keyFile: file('client.key'),
            certFile: file('client.crt'),
            caFile: file('ca.crt'),
            kubernetes: { apiServer: 'https://127.0.0.1:' + api.address().port, namespace: 'test', labelSelector: 'app=hackmd', port: listeners[0].address().port, tokenFile: file('token'), caFile: file('ca.crt') }
          }))
          const result = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'fence-cycle', '--controller-config', file('controller.json')], { timeout: 10000 })
          assert.strictEqual(JSON.parse(result.stdout).phase, 'resumed')
          assert.deepStrictEqual(resumed, [2, 2])
          assert.strictEqual((await store.adapter.pendingRelease()).length, 0)

          const interrupted = await make('controller-a', tls.client)
          await interrupted.start()
          const frozen = await interrupted.drain('cli-takeover')
          await interrupted.beginRelease(frozen.generation, frozen.epoch)
          await interrupted.completeRelease(frozen.generation, frozen.epoch)
          await interrupted.participants[0].runtime.resume(frozen.generation, frozen.epoch)
          interrupted.control.failClosed()
          await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
          const config = JSON.parse(fs.readFileSync(file('controller.json')))
          config.owner = 'controller-b'
          config.keyFile = file('other.key')
          config.certFile = file('other.crt')
          fs.writeFileSync(file('controller.json'), JSON.stringify(config))
          const recovered = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'recover-release', '--controller-config', file('controller.json')], { timeout: 10000 })
          assert.strictEqual(JSON.parse(recovered.stdout).phase, 'resumed')
          assert.deepStrictEqual(resumed, [3, 3])
          assert.strictEqual((await store.adapter.pendingRelease()).length, 0)

          // Kill a real CLI after complete, while the second Pod is still
          // resuming. Let the database lease expire naturally.
          for (const signal of ['SIGTERM', 'SIGKILL']) {
            config.ttlMs = 3000
            config.intervalMs = 250
            fs.writeFileSync(file('controller.json'), JSON.stringify(config))
            holdResume = true
            const entered = new Promise(resolve => { resumeEntered = resolve })
            const child = execFile(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'fence-cycle', '--controller-config', file('controller.json')], { timeout: 10000 }, () => {})
            let stderr = ''
            child.stderr.on('data', data => { stderr += data })
            const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
            try {
              await Promise.race([entered, exited.then(() => { throw new Error('CLI exited before resume: ' + stderr) })])
              child.kill(signal)
              assert.deepStrictEqual(await exited, signal === 'SIGTERM' ? { code: 143, signal: null } : { code: null, signal: 'SIGKILL' })
              assert.strictEqual((await store.adapter.pendingRelease()).length, 1)
              assert.strictEqual((await store.read()).record.phase, 'open')
              assert.strictEqual(await adapter.acquire('controller-a', 30000), null)
              const deadline = Date.now() + 10000
              while (true) {
                const [rows] = await conn.query('SELECT expires_at <= clock_timestamp() AS expired FROM hackmd_write_fence_lease WHERE id=1')
                if (rows[0].expired) break
                if (Date.now() > deadline) throw new Error('lease did not expire')
                await new Promise(resolve => setTimeout(resolve, 50))
              }
              holdResume = false
              releaseResume()
              config.owner = 'controller-a'
              config.keyFile = file('client.key')
              config.certFile = file('client.crt')
              config.ttlMs = 30000
              config.intervalMs = 10000
              fs.writeFileSync(file('controller.json'), JSON.stringify(config))
              const recovery = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'recover-release', '--controller-config', file('controller.json')], { timeout: 10000 })
              assert.strictEqual(JSON.parse(recovery.stdout).phase, 'resumed')
              assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
              config.owner = 'controller-b'
              config.keyFile = file('other.key')
              config.certFile = file('other.crt')
            } finally {
              holdResume = false
              if (releaseResume) releaseResume()
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
            }
          }
          assert.deepStrictEqual(resumed, [5, 5])
          if (process.env.HACKMD_TEST_PG_DUMP) {
            config.pgDump = process.env.HACKMD_TEST_PG_DUMP
            fs.writeFileSync(file('controller.json'), JSON.stringify(config))
            fs.mkdirSync(file('uploads'))
            fs.writeFileSync(file('uploads/test.txt'), 'snapshot payload')
            fs.writeFileSync(file('app-config.json'), '{}')
            fs.writeFileSync(file('source.json'), '{}')
            const captured = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'capture', '--controller-config', file('controller.json'), '--uploads-root', file('uploads'), '--config', file('app-config.json'), '--output', file('snapshot.tar.zst'), '--source', file('source.json'), '--job', file('job.json')], { timeout: 15000 })
            assert.strictEqual(JSON.parse(captured.stdout).output, file('snapshot.tar.zst'))
            assert.strictEqual(JSON.parse(fs.readFileSync(file('job.json'))).state, 'completed')
            assert.deepStrictEqual(resumed, [6, 6])
            assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
            const inspected = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'inspect', '--input', file('snapshot.tar.zst')])
            assert.strictEqual(JSON.parse(inspected.stdout).manifest.source.uploads.entryCount, 1)
            config.pgDump = file('failed-dump')
            fs.writeFileSync(config.pgDump, '#!/bin/sh\nexit 3\n', { mode: 0o700 })
            fs.writeFileSync(file('controller.json'), JSON.stringify(config))
            const captureArgs = suffix => [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'capture', '--controller-config', file('controller.json'), '--uploads-root', file('uploads'), '--config', file('app-config.json'), '--output', file(suffix + '.tar.zst'), '--source', file('source.json'), '--job', file(suffix + '.json')]
            await assert.rejects(promisify(execFile)(process.execPath, captureArgs('failed')), /pg_dump failed/)
            assert.strictEqual(fs.existsSync(file('failed.tar.zst')), false)
            assert.strictEqual(JSON.parse(fs.readFileSync(file('failed.json'))).state, 'failed')
            assert.deepStrictEqual(resumed, [7, 7])
            assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
            config.pgDump = file('lost-dump')
            fs.writeFileSync(config.pgDump, '#!/bin/sh\nprintf PGDMPfake > "$4"\ntouch "' + file('dump-started') + '"\nwhile [ ! -f "' + file('dump-release') + '" ]; do sleep 0.1; done\n', { mode: 0o700 })
            fs.writeFileSync(file('controller.json'), JSON.stringify(config))
            const pending = promisify(execFile)(process.execPath, captureArgs('lost'), { timeout: 15000 })
            const rejected = assert.rejects(pending, /snapshot failed/)
            try {
              const deadline = Date.now() + 10000
              while (!fs.existsSync(file('dump-started'))) {
                if (Date.now() > deadline) throw new Error('dump did not start')
                await new Promise(resolve => setTimeout(resolve, 50))
              }
              await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
            } finally { fs.writeFileSync(file('dump-release'), '') }
            await rejected
            assert.strictEqual(fs.existsSync(file('lost.tar.zst')), false)
            assert.strictEqual(JSON.parse(fs.readFileSync(file('lost.json'))).state, 'recovery-required')
            assert.strictEqual((await store.read()).record.phase, 'frozen')
            assert.deepStrictEqual(resumed, [7, 7])
            const frozenRecord = (await store.read()).record
            config.owner = 'controller-a'
            config.keyFile = file('client.key')
            config.certFile = file('client.crt')
            fs.writeFileSync(file('controller.json'), JSON.stringify(config))
            const recoverArgs = [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'recover-frozen', '--controller-config', file('controller.json')]
            const recoveredFrozen = await promisify(execFile)(process.execPath, recoverArgs, { timeout: 10000 })
            assert.strictEqual(JSON.parse(recoveredFrozen.stdout).generation, frozenRecord.generation)
            assert.strictEqual(JSON.parse(recoveredFrozen.stdout).epoch, frozenRecord.epoch)
            assert.strictEqual((await store.read()).record.phase, 'open')
            assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
            assert.deepStrictEqual(resumed, [8, 8])
            assert.strictEqual(fs.existsSync(file('lost.tar.zst')), false)
            const releasing = await make('controller-b', tls.other)
            await releasing.start()
            const frozenAgain = await releasing.drain('releasing-takeover')
            await releasing.beginRelease(frozenAgain.generation, frozenAgain.epoch)
            releasing.control.failClosed()
            await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
            const recoveredReleasing = await promisify(execFile)(process.execPath, recoverArgs, { timeout: 10000 })
            assert.strictEqual(JSON.parse(recoveredReleasing.stdout).epoch, frozenAgain.epoch)
            assert.deepStrictEqual(resumed, [9, 9])
            assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
            config.ttlMs = 3000
            config.intervalMs = 250
            config.pgDump = file('interrupt-dump')
            fs.writeFileSync(config.pgDump, '#!/bin/sh\ntrap "" TERM\necho $$ > "' + file('dump-pid') + '"\nprintf PGDMPpartial > "$4"\nwhile :; do :; done\n', { mode: 0o700 })
            fs.writeFileSync(file('controller.json'), JSON.stringify(config))
            const child = execFile(process.execPath, captureArgs('interrupted'), { timeout: 15000 }, () => {})
            const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
            let dumpPID
            try {
              const deadline = Date.now() + 10000
              while (!fs.existsSync(file('dump-pid'))) {
                if (Date.now() > deadline) throw new Error('interrupt dump did not start')
                await new Promise(resolve => setTimeout(resolve, 50))
              }
              dumpPID = Number(fs.readFileSync(file('dump-pid'), 'utf8'))
              child.kill('SIGTERM')
              assert.deepStrictEqual(await exited, { code: 143, signal: null })
              assert.throws(() => process.kill(dumpPID, 0), /ESRCH/)
              assert.strictEqual(fs.existsSync(file('interrupted.tar.zst')), false)
              assert.strictEqual(JSON.parse(fs.readFileSync(file('interrupted.json'))).state, 'recovery-required')
              assert.strictEqual((await store.read()).record.phase, 'frozen')
              while (true) {
                const [rows] = await conn.query('SELECT expires_at <= clock_timestamp() AS expired FROM hackmd_write_fence_lease WHERE id=1')
                if (rows[0].expired) break
                if (Date.now() > deadline) throw new Error('interrupt lease did not expire')
                await new Promise(resolve => setTimeout(resolve, 50))
              }
              config.owner = 'controller-b'
              config.keyFile = file('other.key')
              config.certFile = file('other.crt')
              config.ttlMs = 30000
              config.intervalMs = 10000
              fs.writeFileSync(file('controller.json'), JSON.stringify(config))
              await promisify(execFile)(process.execPath, recoverArgs)
              assert.deepStrictEqual(resumed, [10, 10])
              const job = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'inspect-job', '--job', file('interrupted.json')])
              assert.strictEqual(JSON.parse(job.stdout).safeToComplete, false)
              assert.strictEqual(JSON.parse(job.stdout).state, 'recovery-required')
              const interruptedJob = JSON.parse(fs.readFileSync(file('interrupted.json')))
              fs.writeFileSync(file('job-evidence.json'), JSON.stringify({
                jobId: interruptedJob.jobId,
                revision: interruptedJob.revision,
                generation: interruptedJob.generation,
                ownerTerminated: true,
                noInFlightPublication: true
              }))
              const reconciled = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'reconcile-job', '--controller-config', file('controller.json'), '--job', file('interrupted.json'), '--evidence', file('job-evidence.json')])
              assert.strictEqual(JSON.parse(reconciled.stdout).state, 'failed')
              assert.strictEqual(fs.existsSync(file('interrupted.tar.zst')), false)
            } finally {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
              if (dumpPID) { try { process.kill(dumpPID, 'SIGKILL') } catch (err) { /* best-effort fixture cleanup */ } }
            }
            const partial = await make('controller-a', tls.client)
            await partial.start()
            const nextEpoch = (await store.read()).record.epoch + 1
            await partial.control.transition({ type: 'begin', generation: 'partial-drain', epoch: nextEpoch })
            await partial.participants[0].runtime.drain('partial-drain', nextEpoch)
            partial.control.failClosed()
            fs.writeFileSync(file('diagnostics.json'), JSON.stringify({ hackmdRoot: config.hackmdRoot, databaseUrlFile: config.databaseUrlFile }))
            const diagnostic = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'inspect-fence', '--controller-config', file('diagnostics.json')])
            const report = JSON.parse(diagnostic.stdout)
            assert.strictEqual(report.fence.phase, 'draining')
            assert.strictEqual(report.fence.generation, 'partial-drain')
            assert.strictEqual(report.members.length, 2)
            assert.strictEqual(report.safeToForceOpen, false)
            assert.strictEqual(report.safeToRevoke, false)
            assert.strictEqual(report.readOnly, true)
            await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
            const recoveredDrain = await promisify(execFile)(process.execPath, recoverArgs)
            assert.strictEqual(JSON.parse(recoveredDrain.stdout).epoch, nextEpoch)
            assert.strictEqual(JSON.parse(recoveredDrain.stdout).generation, 'partial-drain')
            assert.deepStrictEqual(resumed, [11, 11])
            assert.strictEqual((await store.adapter.pendingRelease()).length, 0)
            const orphan = { podUID: 'orphan', processBootID: 'dead-boot' }
            await membership.register(orphan)
            const evidence = { ...orphan, epoch: nextEpoch, ownerTerminated: true, persistenceReviewed: true }
            fs.writeFileSync(file('revoke.json'), JSON.stringify(evidence))
            const revokeArgs = [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'revoke-boot', '--controller-config', file('controller.json'), '--evidence', file('revoke.json')]
            const revoked = await promisify(execFile)(process.execPath, revokeArgs)
            assert.strictEqual(JSON.parse(revoked.stdout).revoked, true)
            assert.strictEqual((await membership.list()).length, 2)
            await assert.rejects(membership.register(orphan), /retired Pod boot/)
            await assert.rejects(promisify(execFile)(process.execPath, recoverArgs), /no recoverable frozen generation/)
            await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
            const abandoned = await make('controller-a', tls.client)
            await abandoned.start()
            await abandoned.control.transition({ type: 'begin', generation: 'abandoned', epoch: nextEpoch + 1 })
            abandoned.control.failClosed()
            await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
            fs.writeFileSync(file('quarantine.json'), JSON.stringify({ phase: 'draining', generation: 'abandoned', epoch: nextEpoch + 1, abandonCapture: true }))
            const quarantined = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'quarantine-fence', '--controller-config', file('controller.json'), '--evidence', file('quarantine.json')])
            assert.strictEqual(JSON.parse(quarantined.stdout).phase, 'failed')
            assert.strictEqual((await store.read()).record.generation, 'abandoned')
            assert.strictEqual((await membership.list()).length, 2)
            assert.strictEqual(await store.canAdmit(nextEpoch + 1), false)
            const oldMembers = await membership.list()
            const coldEvidence = { epoch: nextEpoch + 1, generation: 'abandoned', members: oldMembers, allWritersStopped: true, persistenceReviewed: true, abandonCapture: true }
            const { coldRecover } = require('../lib/writeFenceOperator')
            const coldOptions = { db: conn, owner: 'controller-b', evidence: coldEvidence }
            await conn.query("INSERT INTO hackmd_realtime_note_authority VALUES ('26000000-0000-4000-8000-000000000026', 9, :podUID, :processBootID)", { replacements: oldMembers[0] })
            const before = await store.read()
            const [tombstones] = await conn.query('SELECT pod_uid, boot_id FROM hackmd_write_fence_retired_boots ORDER BY pod_uid, boot_id')
            const unchanged = async () => {
              assert.deepStrictEqual(await store.read(), before)
              assert.deepStrictEqual(await membership.list(), oldMembers)
              const [after] = await conn.query('SELECT pod_uid, boot_id FROM hackmd_write_fence_retired_boots ORDER BY pod_uid, boot_id')
              assert.deepStrictEqual(after, tombstones)
              const [authorities] = await conn.query('SELECT generation, pod_uid, boot_id FROM hackmd_realtime_note_authority')
              assert.deepStrictEqual(authorities, [{ generation: '9', pod_uid: oldMembers[0].podUID, boot_id: oldMembers[0].processBootID }])
            }
            for (const patch of [{ allWritersStopped: false }, { epoch: nextEpoch }, { generation: 'wrong' }, { members: oldMembers.slice(1) }]) {
              await assert.rejects(coldRecover({ ...coldOptions, evidence: { ...coldEvidence, ...patch } }), /evidence required|fence mismatch|membership mismatch/)
              await unchanged()
              await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
            }
            await conn.query("CREATE FUNCTION reject_cold_open() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.phase='open' THEN RAISE EXCEPTION 'injected cold rollback'; END IF; RETURN NEW; END $$")
            await conn.query('CREATE TRIGGER reject_cold_open BEFORE UPDATE ON hackmd_write_fence FOR EACH ROW EXECUTE FUNCTION reject_cold_open()')
            try {
              await assert.rejects(coldRecover(coldOptions), /injected cold rollback/)
              await unchanged()
            } finally {
              await conn.query('DROP TRIGGER reject_cold_open ON hackmd_write_fence')
              await conn.query('DROP FUNCTION reject_cold_open()')
              await conn.query('UPDATE hackmd_write_fence_lease SET expires_at=clock_timestamp() WHERE id=1')
            }
            fs.writeFileSync(file('cold.json'), JSON.stringify(coldEvidence))
            const cold = await promisify(execFile)(process.execPath, [process.env.HACKMD_TEST_SNAPSHOT_CLI, 'cold-recover', '--controller-config', file('controller.json'), '--evidence', file('cold.json')])
            assert.strictEqual(JSON.parse(cold.stdout).epoch, nextEpoch + 2)
            assert.strictEqual((await store.read()).record.phase, 'open')
            assert.deepStrictEqual(await membership.list(), [])
            const [authorities] = await conn.query('SELECT generation, pod_uid, boot_id FROM hackmd_realtime_note_authority')
            assert.deepStrictEqual(authorities, [{ generation: '9', pod_uid: null, boot_id: null }])
            for (const member of oldMembers) await assert.rejects(membership.register(member), /retired Pod boot/)
            await membership.register({ ...oldMembers[0], processBootID: 'fresh-boot' })
            assert.strictEqual((await membership.list()).length, 1)
          }
        } finally { await new Promise(resolve => api.close(resolve)) }
      }
    } finally {
      for (const control of controls) control.failClosed()
      await Promise.all(listeners.map(listener => new Promise(resolve => listener.close(resolve))))
    }
  })

  it('runs all phases and reauthorizes replay after lease takeover', async () => {
    const client = await makeClient()
    await client.drain('g', 1)
    activeToken = 2
    await assert.rejects(client.drain('g', 1), /409/)
    lease.token = 2
    await client.drain('g', 1)
    for (const type of ['prepareResume', 'confirmReleasing', 'resume']) await client[type]('g', 1)
    assert.deepStrictEqual(calls, ['drain', 'prepareResume', 'confirmReleasing', 'resume'])
  })

  it('rejects a trusted CA certificate without owner binding and a spoofed owner', async () => {
    const other = await makeClient(identity, tls.other)
    await assert.rejects(other.drain('g', 1), /403/)
    const client = await makeClient()
    lease.owner = 'controller-b'
    await assert.rejects(client.drain('g', 1), /403/)
    assert.deepStrictEqual(calls, [])
  })

  it('rejects replacement boot before executing a mutation', async () => {
    const client = await makeClient({ ...identity, processBootID: 'old-boot' })
    await assert.rejects(client.drain('g', 1), /409/)
    assert.deepStrictEqual(calls, [])
  })
})
