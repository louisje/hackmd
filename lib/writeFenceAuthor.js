'use strict'

// Explicit opt-in for realtime Author.findOrCreate. The author row must be
// created in the same PostgreSQL transaction as the durable epoch read lock.
// Caller must not publish the author to realtime state until run() commits.
function createFencedAuthorWriter (Author, writer) {
  if (!Author || typeof Author.findOrCreate !== 'function' ||
      !writer || typeof writer.run !== 'function') {
    throw new TypeError('Author model and durable writer runtime required')
  }
  return async function findOrCreateAuthor (noteId, userId, color) {
    return writer.run(async transaction => {
      const [author] = await Author.findOrCreate({
        where: { noteId, userId },
        defaults: { noteId, userId, color },
        transaction
      })
      return author
    })
  }
}

exports.createFencedAuthorWriter = createFencedAuthorWriter
