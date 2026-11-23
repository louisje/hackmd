/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFencePostgresAdapter } = require('../lib/writeFencePostgresAdapter')

describe('PostgreSQL durable fence lease CAS SQL', () => {
  it('checks lease expiry again at the final fence update', async () => {
    let captured
    const adapter = new WriteFencePostgresAdapter({
      getDialect: () => 'postgres',
      query: async (sql, options) => {
        captured = { sql, options }
        return [[{ revision: '2' }]]
      }
    })
    const next = { epoch: 2, phase: 'draining', generation: 'g2' }
    assert.strictEqual(await adapter.compareAndSwapWithLease(1, next, 'controller', 3), true)
    assert.match(captured.sql, /valid_lease AS MATERIALIZED/)
    assert.match(captured.sql, /FOR UPDATE/)
    assert.match(captured.sql, /AND EXISTS\s*\(\s*SELECT 1 FROM hackmd_write_fence_lease/)
    assert.match(captured.sql, /lease\.expires_at > clock_timestamp\(\)/)
    assert.strictEqual(captured.options.replacements.token, 3)
  })
})
