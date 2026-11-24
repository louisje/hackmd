/* eslint-env mocha */
'use strict'
const assert = require('assert')
const { persistAuthor } = require('../../lib/realtime/authorPersistence')

describe('Realtime Author publication', () => {
  const user = { color: 'red', photo: 'photo', name: 'name' }
  const models = { Author: { findOrCreate: async () => [{ userId: 'u', color: 'red' }] } }
  it('publishes only after commit', async () => {
    const note = { id: 'n', authors: {} }
    let release
    const commit = new Promise(resolve => { release = resolve })
    const runtime = { run: async fn => { const result = await fn({}); await commit; return result } }
    const pending = persistAuthor(models, runtime, note, 'u', user, () => true)
    assert.deepStrictEqual(note.authors, {})
    release()
    await pending
    assert.deepStrictEqual(note.authors.u, { userid: 'u', color: 'red', photo: 'photo', name: 'name' })
  })
  it('does not publish after rejection or note eviction', async () => {
    const note = { id: 'n', authors: {} }
    await assert.rejects(persistAuthor(models, { run: async () => { throw new Error('closed') } }, note, 'u', user, () => true), /closed/)
    await persistAuthor(models, { run: fn => fn({}) }, note, 'u', user, () => false)
    assert.deepStrictEqual(note.authors, {})
  })
})
