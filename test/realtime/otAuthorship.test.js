/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { EventEmitter } = require('events')
const Sequelize = require('sequelize')
const Note = require('../../lib/models/note')({ define: () => ({}) }, Sequelize.DataTypes)
const Editor = require('../../lib/ot/editor-socketio-server')
const config = require('../../lib/config')
function ranges (a) { return a.map(x => x.slice(0, 3)) }
function socket (id) {
  const s = new EventEmitter()
  s.id = id
  s.join = () => {}
  s.broadcast = { in: () => ({ emit: () => {} }) }
  return s
}
describe('OT authorship consistency', () => {
  it('replaces text without negative coordinates, including Unicode', () => {
    assert.deepEqual(ranges(Note.updateAuthorshipByOperation([-30, '中文 snapshot revision'], 'alice', [])), [['alice', 0, 20]])
  })
  it('preserves output cursor after a middle deletion', () => {
    assert.deepEqual(ranges(Note.updateAuthorshipByOperation([2, -2, 'X', 2], 'alice', [['bob', 0, 6, 1, 1]])), [['bob', 0, 2], ['alice', 2, 3], ['bob', 3, 5]])
  })
  it('uses transformed operations for concurrent edits', () => {
    let authors = []
    const applied = []
    const editor = new Editor('abc', [], 'note', null, (s, op) => { applied.push(op); authors = Note.updateAuthorshipByOperation(op, s.id, authors) })
    const a = socket('alice'); const b = socket('bob')
    editor.addClient(a); editor.addClient(b)
    a.emit('operation', 0, ['X', 3], null)
    b.emit('operation', 0, [3, 'Y'], null)
    assert.equal(editor.document, 'XabcY')
    assert.deepEqual(applied, [['X', 3], [4, 'Y']])
    assert.deepEqual(ranges(authors), [['alice', 0, 1], ['bob', 4, 5]])
  })
  it('does not attribute an operation rejected by the length limit', () => {
    let callbacks = 0
    const editor = new Editor('abc', [], 'note', null, () => { callbacks++ })
    const a = socket('alice'); editor.addClient(a)
    a.emit('operation', 0, ['X'.repeat(config.documentMaxLength), 3], null)
    assert.equal(editor.document, 'abc')
    assert.equal(callbacks, 0)
  })
})
