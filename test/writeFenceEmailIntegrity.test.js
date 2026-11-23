/* eslint-env mocha */
'use strict'

const assert = require('assert')
const { inspectEmailCollisions } = require('../lib/writeFenceEmailIntegrity')

describe('Email integrity preflight', () => {
  it('rejects unsupported connections without running SQL', async () => {
    await assert.rejects(inspectEmailCollisions({ getDialect: () => 'sqlite', query: () => { throw new Error('unexpected') } }), /PostgreSQL/)
  })

  it('uses a read-only grouping query and returns collisions', async () => {
    let sql
    const expected = [{ normalized_email: 'a@example.test', account_count: 2 }]
    const result = await inspectEmailCollisions({
      getDialect: () => 'postgres',
      query: async statement => { sql = statement; return [expected, {}] }
    })
    assert.strictEqual(result, expected)
    assert.match(sql, /HAVING count\(\*\) > 1/)
    assert.match(sql, /FROM "Users"/)
    assert.doesNotMatch(sql, /\b(DELETE|UPDATE|INSERT|ALTER)\b/i)
  })
})
