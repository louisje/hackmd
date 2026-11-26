/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { replayJournal } = require('../../lib/realtime/noteJournalReplay')

describe('Note journal replay', () => {
  it('reconstructs transformed operations after checkpoint without mutating input', () => {
    const input = { content: 'BASE-A', authorship: [], checkpoint: 1, entries: [{ applied_revision: '2', operation: [4, '-B', 2], author_id: null, authorship_timestamp: '123' }], updateAuthorship: (op, id, authors, timestamp) => authors.concat(timestamp) }
    assert.deepEqual(replayJournal(input), { content: 'BASE-B-A', authorship: [123], revision: 2, lastChange: { authorId: null, timestamp: 123 } })
    assert.deepEqual(input.authorship, [])
    assert.throws(() => replayJournal({ ...input, checkpoint: 0 }), /sequence/)
    assert.throws(() => replayJournal({ ...input, content: '' }))
  })
})
