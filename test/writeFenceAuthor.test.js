/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { createFencedAuthorWriter } = require('../lib/writeFenceAuthor')

describe('durable Author writer (opt-in)', () => {
  it('creates Author inside the writer transaction and returns only after commit', async () => {
    let release
    let inserted
    const commit = new Promise(resolve => { release = resolve })
    const entered = new Promise(resolve => { inserted = resolve })
    const transaction = { id: 1 }
    const author = { noteId: 'n', userId: 'u', color: '#abc' }
    const writer = {
      async run (operation) {
        const result = await operation(transaction)
        inserted()
        await commit
        return result
      }
    }
    const model = {
      async findOrCreate (options) {
        assert.strictEqual(options.transaction, transaction)
        assert.deepStrictEqual(options.where, { noteId: 'n', userId: 'u' })
        assert.deepStrictEqual(options.defaults, author)
        return [author, true]
      }
    }
    const findAuthor = createFencedAuthorWriter(model, writer)
    let settled = false
    const pending = findAuthor('n', 'u', '#abc').then(value => {
      settled = true
      return value
    })
    await entered
    assert.strictEqual(settled, false)
    release()
    assert.strictEqual(await pending, author)
  })

  it('does not mutate when writer admission rejects', async () => {
    let calls = 0
    const findAuthor = createFencedAuthorWriter({
      findOrCreate: async () => { calls++ }
    }, { run: async () => { throw new Error('epoch closed') } })
    await assert.rejects(findAuthor('n', 'u', '#abc'), /epoch closed/)
    assert.strictEqual(calls, 0)
  })

  it('propagates transaction errors without publishing an Author', async () => {
    const findAuthor = createFencedAuthorWriter({
      findOrCreate: async () => { throw new Error('postgres failed') }
    }, { run: async operation => operation({ id: 1 }) })
    await assert.rejects(findAuthor('n', 'u', '#abc'), /postgres failed/)
  })
})
