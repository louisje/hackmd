/* eslint-env mocha */
'use strict'

const assert = require('assert').strict
const { generateKeyPairSync, randomUUID } = require('crypto')
const { createNotePeerBootIssuer } = require('../../lib/realtime/notePeerBootIssuer')

describe('Note peer boot issuer', function () {
  const podUID = randomUUID()
  const processBootID = randomUUID()
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1', publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const request = { token: 'test-token', podUID, processBootID, publicKey }
  const namespace = 'isolated'
  const serviceAccount = 'peer'
  const audience = 'note-peer-issuer'
  const servername = 'peer.test'
  const user = { username: 'system:serviceaccount:isolated:peer', extra: { 'authentication.kubernetes.io/pod-uid': [podUID] } }
  const status = { authenticated: true, audiences: [audience], user }

  it('passes only authenticated identity and the normalized public key to the signer', async function () {
    const issue = createNotePeerBootIssuer({
      namespace,
      serviceAccount,
      audience,
      servername,
      reviewToken: async review => {
        assert.deepEqual(review, { token: request.token, audiences: [audience] })
        return status
      },
      signLeaf: async input => {
        assert.deepEqual(input, { namespace, podUID, processBootID, servername, publicKey })
        return 'leaf'
      }
    })
    assert.equal(await issue(request), 'leaf')
  })

  it('rejects wrong audiences, identities and unbound tokens before signing', async function () {
    const rejected = [
      { ...status, authenticated: false },
      { ...status, audiences: ['other-issuer'] },
      { ...status, user: { ...user, username: 'system:serviceaccount:other:peer' } },
      { ...status, user: { ...user, extra: {} } },
      { ...status, user: { ...user, extra: { 'authentication.kubernetes.io/pod-uid': [randomUUID()] } } }
    ]
    for (const result of rejected) {
      const issue = createNotePeerBootIssuer({
        namespace,
        serviceAccount,
        audience,
        servername,
        reviewToken: async () => result,
        signLeaf: async () => assert.fail('unexpected signing')
      })
      await assert.rejects(issue(request), /workload authentication failed/)
    }
  })
})
