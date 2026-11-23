/* eslint-env mocha */
'use strict'

const assert = require('assert')
const { createFencedUserWriter } = require('../lib/writeFenceUser')

describe('Fenced User email registration', () => {
  it('uses case-insensitive lookup while preserving original email on creation', async () => {
    const transaction = { id: 'writer-tx' }
    let options
    const User = {
      findOrCreate: async opts => { options = opts; return [{ email: opts.defaults.email }, true] },
      findOne: async () => null
    }
    const writer = { run: fn => fn(transaction) }
    const result = await createFencedUserWriter(User, writer).registerEmail('Mixed@Example.test', 'secret')
    assert.strictEqual(result[1], true)
    assert.strictEqual(options.transaction, transaction)
    assert.deepStrictEqual(options.defaults, { email: 'Mixed@Example.test', password: 'secret' })
    const predicate = options.where.email
    assert.strictEqual(predicate.attribute.fn, 'LOWER')
    assert.strictEqual(predicate.logic, 'mixed@example.test')
  })
})
