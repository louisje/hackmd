'use strict'

const TextOperation = require('../ot').TextOperation

// Pure reconstruction: only committed, contiguous transformed operations.
function replayJournal ({ content, authorship, checkpoint, entries, updateAuthorship }) {
  if (!Number.isSafeInteger(checkpoint) || checkpoint < 0) throw new Error('invalid replay checkpoint')
  let revision = checkpoint
  let lastChange = null
  let authors = JSON.parse(JSON.stringify(authorship || []))
  for (const entry of entries) {
    const timestamp = Number(entry.authorship_timestamp)
    if (Number(entry.applied_revision) !== revision + 1 || !Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('invalid journal replay sequence')
    content = TextOperation.fromJSON(entry.operation).apply(content)
    authors = updateAuthorship(entry.operation, entry.author_id, authors, timestamp)
    revision++
    lastChange = { authorId: entry.author_id, timestamp }
  }
  return { content, authorship: authors, revision, lastChange }
}

exports.replayJournal = replayJournal
