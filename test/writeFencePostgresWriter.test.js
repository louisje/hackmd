/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { WriteFencePostgresWriter } = require('../lib/writeFencePostgresWriter')

function fixture (row) {
  let committed = false
  let rolledBack = false
  const tx = { id: 'tx' }
  const sequelize = {
    getDialect: () => 'postgres',
    query: async (sql, options) => {
      assert.match(sql, /FOR SHARE/)
      assert.strictEqual(options.transaction, tx)
      return [row ? [row] : []]
    },
    transaction: async operation => {
      try {
        const result = await operation(tx)
        committed = true
        return result
      } catch (err) {
        rolledBack = true
        throw err
      }
    }
  }
  return { writer: new WriteFencePostgresWriter(sequelize), tx, state: () => ({ committed, rolledBack }) }
}

describe('PostgreSQL writer-side fence transaction', () => {
  it('passes locked transaction to callback only for matching open epoch', async () => {
    const f = fixture({ epoch: '12', phase: 'open' })
    const value = await f.writer.run(12, async tx => {
      assert.strictEqual(tx, f.tx)
      return 'persisted'
    })
    assert.strictEqual(value, 'persisted')
    assert.deepStrictEqual(f.state(), { committed: true, rolledBack: false })
  })

  it('rejects closed, changed, missing and unsafe epoch without running writes', async () => {
    for (const row of [null, { epoch: '12', phase: 'draining' }, { epoch: '13', phase: 'open' },
      { epoch: '9007199254740993', phase: 'open' }]) {
      const f = fixture(row)
      let ran = false
      await assert.rejects(f.writer.run(12, async () => { ran = true }), /fence closed or epoch changed/)
      assert.strictEqual(ran, false)
      assert.strictEqual(f.state().rolledBack, true)
    }
  })

  it('rejects coerced or malformed PostgreSQL epoch values', async () => {
    for (const epoch of [null, undefined, '', ' ', '00', '01', '+12', '12.0', '1.2e1',
      '12x', -1, 12.5, '9007199254740993']) {
      const f = fixture({ epoch, phase: 'open' })
      let ran = false
      await assert.rejects(f.writer.run(12, async () => { ran = true }), /epoch changed/)
      assert.strictEqual(ran, false)
      assert.strictEqual(f.state().rolledBack, true)
    }
  })

  it('can verify inside an existing transaction without creating another one', async () => {
    const f = fixture({ epoch: '3', phase: 'open' })
    await f.writer.verifyTransaction(3, f.tx)
    assert.deepStrictEqual(f.state(), { committed: false, rolledBack: false })
    await assert.rejects(f.writer.verifyTransaction(2, f.tx), /epoch changed/)
  })

  it('rolls back when operation fails', async () => {
    const f = fixture({ epoch: '0', phase: 'open' })
    await assert.rejects(f.writer.run(0, async () => { throw new Error('write failed') }), /write failed/)
    assert.deepStrictEqual(f.state(), { committed: false, rolledBack: true })
  })
})
