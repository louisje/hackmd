'use strict'

const { createFencedAuthorWriter } = require('../writeFenceAuthor')

// Publish only after persistence commits, and only to the current note instance.
async function persistAuthor (models, runtime, note, userId, user, isCurrent) {
  const noteId = note.id
  const author = runtime
    ? await createFencedAuthorWriter(models.Author, runtime)(noteId, userId, user.color)
    : (await models.Author.findOrCreate({ where: { noteId, userId }, defaults: { noteId, userId, color: user.color } }))[0]
  if (author && isCurrent()) {
    note.authors[author.userId] = { userid: author.userId, color: author.color, photo: user.photo, name: user.name }
  }
  return author
}

exports.persistAuthor = persistAuthor
