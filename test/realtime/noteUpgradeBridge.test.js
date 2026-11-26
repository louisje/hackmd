/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const net = require('net')
const { once } = require('events')
const { bridgeNoteUpgrade } = require('../../lib/realtime/noteUpgradeBridge')
const { getRemoteContext } = require('../../lib/realtime/noteRemoteSocket')
describe('remote upgrade bridge', () => {
  const context = { noteId: 'note-a', generation: '1', epoch: 7 }
  async function exchange (path, upgrade = true) {
    let received
    const server = net.createServer(socket => bridgeNoteUpgrade({ socket, context, engine: { handleUpgrade (req, conn) { received = { context: getRemoteContext(req), cookie: req.headers.cookie }; conn.end() } } }))
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const client = net.connect(server.address().port, '127.0.0.1')
    client.resume()
    try {
      await once(client, 'connect')
      const closed = once(client, 'close')
      client.write('GET ' + path + ' HTTP/1.1\r\nHost: localhost\r\nCookie: session=test\r\n' + (upgrade ? 'Connection: Upgrade\r\nUpgrade: websocket\r\n' : '') + '\r\n')
      await closed
      return received
    } finally { client.destroy(); await new Promise(resolve => server.close(resolve)) }
  }
  it('preserves cookie and binds trusted context to the actual request', async () => {
    assert.deepEqual(await exchange('/socket.io/?EIO=4&transport=websocket'), { context, cookie: 'session=test' })
  })
  it('rejects other paths, polling, existing SID and plain HTTP', async () => {
    for (const path of ['/admin', '/socket.io/?EIO=4&transport=polling', '/socket.io/?EIO=4&transport=websocket&sid=old']) assert.equal(await exchange(path), undefined)
    assert.equal(await exchange('/socket.io/?EIO=4&transport=websocket', false), undefined)
  })
})
