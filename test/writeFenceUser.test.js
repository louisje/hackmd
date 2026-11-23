/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createFencedUserWriter } = require('../lib/writeFenceUser')

describe('durable User writer (opt-in)', () => {
  function setup () {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } }
    const calls = []
    const user = {
      id: 'u1',
      deleteToken: 'secret',
      profile: 'old',
      accessToken: 'old',
      refreshToken: 'old',
      async update (changes, options) {
        assert.strictEqual(options.transaction, transaction)
        calls.push('update')
        Object.assign(this, changes)
      },
      async destroy (options) {
        assert.strictEqual(options.transaction, transaction)
        calls.push('destroy')
      }
    }
    const User = {
      async findOrCreate (options) {
        assert.strictEqual(options.transaction, transaction)
        calls.push('findOrCreate')
        return [user, false]
      },
      async findOne (options) {
        assert.strictEqual(options.transaction, transaction)
        assert.strictEqual(options.lock, transaction.LOCK.UPDATE)
        calls.push('findOne')
        return user
      }
    }
    const writer = { run: operation => operation(transaction) }
    return { api: createFencedUserWriter(User, writer), calls, user, writer }
  }

  it('registers email using the durable transaction', async () => {
    const { api, calls } = setup()
    await api.registerEmail('a@example.com', 'password')
    assert.deepStrictEqual(calls, ['findOrCreate'])
  })

  it('locks OAuth user and updates credentials in one transaction', async () => {
    const { api, calls, user } = setup()
    assert.strictEqual(await api.updateOAuthProfile('pid', 'new', 'access', 'refresh'), user)
    assert.deepStrictEqual(calls, ['findOrCreate', 'findOne', 'update'])
    assert.strictEqual(user.refreshToken, 'refresh')
    await api.updateOAuthProfile('pid', 'new', 'access', 'refresh')
    assert.deepStrictEqual(calls, ['findOrCreate', 'findOne', 'update', 'findOrCreate', 'findOne'])
  })

  it('preserves tokens when LDAP/SAML/OpenID supply profile only', async () => {
    const { api, user } = setup()
    await api.updateOAuthProfile('LDAP-user', 'ldap-profile')
    assert.strictEqual(user.profile, 'ldap-profile')
    assert.strictEqual(user.accessToken, 'old')
    assert.strictEqual(user.refreshToken, 'old')
  })

  it('checks delete token under row lock before deleting', async () => {
    const { api, calls } = setup()
    assert.strictEqual(await api.deleteUser('u1', 'wrong'), false)
    assert.strictEqual(await api.deleteUser('u1', 'secret'), true)
    assert.deepStrictEqual(calls, ['findOne', 'findOne', 'destroy'])
  })

  it('never touches the model when epoch admission rejects', async () => {
    const { api, writer, calls } = setup()
    writer.run = () => { throw new Error('epoch closed') }
    await assert.rejects(async () => api.registerEmail('a@example.com', 'p'), /epoch closed/)
    await assert.rejects(async () => api.updateOAuthProfile('p', '{}', 'a', 'r'), /epoch closed/)
    await assert.rejects(async () => api.deleteUser('u1', 'secret'), /epoch closed/)
    assert.deepStrictEqual(calls, [])
  })
})
