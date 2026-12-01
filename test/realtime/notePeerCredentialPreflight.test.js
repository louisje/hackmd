/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { X509Certificate, generateKeyPairSync } = require('crypto')
const { createPeerLeafSigner } = require('../../lib/realtime/notePeerBootIssuerAdapters')
const { verifyNotePeerCredentials } = require('../../lib/realtime/notePeerCredentialPreflight')
const { loadNotePeerCredentials } = require('../../lib/realtime/notePeerConfig')
describe('Note peer credential preflight', function () {
  this.timeout(20000)
  let dir, valid, serverOnly, clientOnly, untrusted
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-preflight-'))
    const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
    const read = name => fs.readFileSync(path.join(dir, name))
    for (const name of ['ca', 'other-ca']) run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', name + '.key', '-out', name + '.crt', '-subj', '/CN=' + name, '-days', '1')
    const leaf = (name, usage, ca = 'ca') => {
      run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=peer.test')
      fs.writeFileSync(path.join(dir, 'ext'), 'subjectAltName=DNS:peer.test\nextendedKeyUsage=' + usage + '\n')
      run('x509', '-req', '-in', name + '.csr', '-CA', ca + '.crt', '-CAkey', ca + '.key', '-CAcreateserial', '-out', name + '.crt', '-days', '1', '-extfile', 'ext')
      const credentials = { key: read(name + '.key'), cert: read(name + '.crt'), ca: read('ca.crt') }
      return { credentials, fingerprint: new X509Certificate(credentials.cert).fingerprint256, servername: 'peer.test' }
    }
    valid = leaf('valid', 'clientAuth,serverAuth')
    serverOnly = leaf('server-only', 'serverAuth')
    clientOnly = leaf('client-only', 'clientAuth')
    untrusted = leaf('untrusted', 'clientAuth,serverAuth', 'other-ca')
  })
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  it('requests a fresh leaf for each boot while keeping the configured trust anchor', async () => {
    const config = { namespace: 'isolated', servername: 'peer.test' }
    const env = { HACKMD_NOTE_PEER_CA_FILE: 'ca.crt', HACKMD_NOTE_PEER_PROVIDER: '/boot-provider' }
    const read = async file => {
      assert.equal(file, 'ca.crt')
      return valid.credentials.ca
    }
    const podUID = 'same-pod'
    const acquire = (processBootID, fixture) => loadNotePeerCredentials({ podUID, processBootID }, config, env, read, async (executable, [arg]) => {
      assert.equal(executable, '/boot-provider')
      assert.deepEqual(JSON.parse(arg), { podUID, processBootID, ...config })
      return { stdout: JSON.stringify({ key: fixture.credentials.key.toString(), cert: fixture.credentials.cert.toString(), ca: 'ignored' }) }
    })
    const first = await acquire('first', valid)
    const second = await acquire('second', serverOnly)
    assert.notEqual(first.fingerprint, second.fingerprint)
    assert.equal(second.credentials.ca, valid.credentials.ca)
  })

  it('redacts provider failures and forbids fallback to static leaves', async () => {
    const config = { namespace: 'isolated', servername: 'peer.test' }
    const env = { HACKMD_NOTE_PEER_CA_FILE: 'ca.crt', HACKMD_NOTE_PEER_PROVIDER: '/boot-provider' }
    const read = async () => valid.credentials.ca
    const run = async () => { throw new Error('private provider output') }
    await assert.rejects(loadNotePeerCredentials({}, config, env, read, run), { message: 'Note peer credential provider failed' })
    await assert.rejects(loadNotePeerCredentials({}, config, { ...env, HACKMD_NOTE_PEER_KEY_FILE: 'tls.key' }, read, run), /mutually exclusive/)
  })

  it('signs a fresh leaf for a locally generated P-256 key and passes mutual TLS', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { format: 'pem', type: 'spki' },
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' }
    })
    const signLeaf = createPeerLeafSigner({ caCert: path.join(dir, 'ca.crt'), caKey: path.join(dir, 'ca.key') })
    const request = { publicKey, servername: 'peer.test' }
    const [cert, second] = await Promise.all([signLeaf(request), signLeaf(request)])
    const fingerprint = new X509Certificate(cert).fingerprint256
    assert.notEqual(fingerprint, new X509Certificate(second).fingerprint256)
    await verifyNotePeerCredentials({
      credentials: { key: privateKey, cert, ca: valid.credentials.ca },
      fingerprint,
      servername: request.servername
    })
  })

  it('accepts an authorized dual-use certificate', async () => verifyNotePeerCredentials(valid))
  it('rejects a wrong DNS identity', async () => assert.rejects(verifyNotePeerCredentials({ ...valid, servername: 'wrong.test' })))
  it('rejects a certificate outside the trust chain', async () => assert.rejects(verifyNotePeerCredentials(untrusted)))
  it('rejects server-only and client-only certificate usage', async () => {
    await assert.rejects(verifyNotePeerCredentials(serverOnly))
    await assert.rejects(verifyNotePeerCredentials(clientOnly))
  })
  it('rejects the wrong expected fingerprint', async () => assert.rejects(verifyNotePeerCredentials({ ...valid, fingerprint: serverOnly.fingerprint })))
  it('preserves deployments without an explicit DNS name', async () => verifyNotePeerCredentials({ ...valid, servername: undefined }))
})
