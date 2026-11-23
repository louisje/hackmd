/* eslint-env mocha */
'use strict'

const assert = require('assert')
const migration = require('../lib/migrations/20261123210000-email-case-insensitive-unique-postgres')

describe('Email case-insensitive unique index migration', () => {
  it('does not run PostgreSQL SQL on other dialects', async () => {
    const db = { getDialect: () => 'sqlite', query: () => { throw new Error('unexpected query') } }
    await migration.up({ sequelize: db })
    await migration.down({ sequelize: db })
  })

  it('rejects collisions without creating an index', async () => {
    const statements = []
    const db = {
      getDialect: () => 'postgres',
      transaction: fn => fn({}),
      query: async sql => {
        statements.push(sql)
        if (sql.includes('HAVING count(*)')) return [[{ email: 'a@example.test', count: 2 }]]
        return [[], {}]
      }
    }
    await assert.rejects(migration.up({ sequelize: db }), /duplicate accounts/)
    assert(!statements.some(sql => sql.includes('CREATE UNIQUE INDEX')))
  })

  it('locks, checks and creates a unique expression index', async () => {
    const statements = []
    const db = {
      getDialect: () => 'postgres',
      transaction: fn => fn({}),
      query: async sql => { statements.push(sql); return [[], {}] }
    }
    await migration.up({ sequelize: db })
    assert.match(statements[0], /LOCK TABLE/)
    assert.match(statements[1], /HAVING count\(\*\)/)
    assert.match(statements[2], /CREATE UNIQUE INDEX IF NOT EXISTS/)
    assert.match(statements[2], /lower\(email\)/)
  })
})
