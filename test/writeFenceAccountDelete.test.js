/* eslint-env mocha */
'use strict'

const assert = require('assert')
const { createFencedAccountDelete } = require('../lib/writeFenceAccountDelete')

describe('Interim durable account deletion policy', () => {
  it('revalidates the token under lock and refuses deletion until reference writers are coordinated', async () => {
    const transaction = { LOCK: { UPDATE: 'UPDATE' } }
    const models = { User: { findOne: async options => {
      assert.strictEqual(options.transaction, transaction)
      assert.strictEqual(options.lock, 'UPDATE')
      return { deleteToken: 'valid', destroy: () => assert.fail('must not delete') }
    } } }
    const remove = createFencedAccountDelete(models, { run: fn => fn(transaction) })
    assert.strictEqual(await remove('user', 'wrong'), 'forbidden')
    assert.strictEqual(await remove('user', 'valid'), 'unsupported')
  })
})
