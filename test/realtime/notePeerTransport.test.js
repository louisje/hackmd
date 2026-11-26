/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { X509Certificate } = require('crypto')
const { once } = require('events')
const { createNotePeerServer, connectNotePeer } = require('../../lib/realtime/notePeerTransport')
describe('Note peer TLS transport', function () {
  this.timeout(20000)
  let dir, tls, server, origin, calls, sockets, tunnelHandler
  before(() => {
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
    calls = 0
    tunnelHandler = socket => socket.pipe(socket)
    sockets = new Set()
    server = createNotePeerServer({ credentials: tls.server,
      timeoutMs: 300,
      admit: async (cert, request) => {
        if (cert.fingerprint256 !== new X509Certificate(tls.client.cert).fingerprint256 || request.generation !== '1') throw Error('denied')
        if (request.delay) await new Promise(resolve => setTimeout(resolve, 600))
        return request
      },
      onTunnel: socket => { calls++; tunnelHandler(socket) } })
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    origin = 'https://127.0.0.1:' + server.address().port
  })
  afterEach(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)) })
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const connect = (overrides = {}) => connectNotePeer({ origin, credentials: tls.client, request: { generation: '1' }, fingerprint: new X509Certificate(tls.server.cert).fingerprint256, timeoutMs: 1000, ...overrides })
  it('transfers bytes bidirectionally after admission', async () => {
    const socket = await connect()
    try { const received = once(socket, 'data'); socket.write('hello'); assert.equal(String((await received)[0]), 'hello'); assert.equal(calls, 1) } finally { socket.destroy() }
  })
  it('rejects a trusted CA peer with an unbound certificate', async () => {
    await assert.rejects(connect({ credentials: tls.other })); assert.equal(calls, 0)
  })
  it('rejects a wrong destination fingerprint', async () => {
    await assert.rejects(connect({ fingerprint: new X509Certificate(tls.other.cert).fingerprint256 }), /certificate mismatch/); assert.equal(calls, 0)
  })
  it('rejects stale generation and admission timeout', async () => {
    await assert.rejects(connect({ request: { generation: '2' } }))
    await assert.rejects(connect({ request: { generation: '1', delay: true } })); assert.equal(calls, 0)
  })
  it('carries real Socket.IO traffic to the owner Engine.IO server', async () => {
    const { Server } = require('socket.io')
    const { io: client } = require('socket.io-client')
    const http = require('http')
    const { bridgeNoteUpgrade } = require('../../lib/realtime/noteUpgradeBridge')
    const { createRemoteSocketGuard } = require('../../lib/realtime/noteRemoteSocket')
    const ownerHttp = http.createServer()
    const io = new Server(ownerHttp)
    io.use((socket, next) => next(socket.request.headers.cookie === 'sid=test' ? undefined : Error('invalid session')))
    io.use(createRemoteSocketGuard({ parseNoteId: async socket => socket.handshake.query.noteId, verifyOwner: async context => context.generation === '1' }))
    io.on('connection', socket => socket.on('echo', (value, ack) => ack(value)))
    tunnelHandler = socket => bridgeNoteUpgrade({ engine: io.engine, socket, context: { noteId: 'note-a', generation: '1', epoch: 7 } })
    const ingress = http.createServer()
    const ingressIO = new Server(ingress)
    require('../../lib/realtime/noteIngressRouting').installNoteIngressRouting({
      server: ingress,
      engine: ingressIO.engine,
      resolveNote: async req => new URL(req.url, 'http://localhost').searchParams.get('noteId'),
      observedEpoch: () => 7,
      resolveRoute: async () => ({ kind: 'remote' }),
      connectPeer: async () => connect()
    })
    ingress.listen(0, '127.0.0.1'); await once(ingress, 'listening')
    const clients = []
    const open = (noteId, cookie = 'sid=test') => {
      const socket = client('http://127.0.0.1:' + ingress.address().port, { transports: ['websocket'], reconnection: false, forceNew: true, query: { noteId }, extraHeaders: { Cookie: cookie } })
      clients.push(socket)
      return socket
    }
    try {
      const valid = open('note-a')
      await once(valid, 'connect')
      assert.equal(await valid.timeout(1000).emitWithAck('echo', '中文協作'), '中文協作')
      assert.match((await once(open('note-b'), 'connect_error'))[0].message, /admission rejected/)
      assert.match((await once(open('note-a', 'bad'), 'connect_error'))[0].message, /invalid session/)
    } finally {
      clients.forEach(socket => socket.disconnect())
      await new Promise(resolve => io.close(resolve))
      await new Promise(resolve => ingressIO.close(resolve))
    }
  })
})
