'use strict'

// The caller must have retired the exact old boot and reviewed persistence.
function recoverRetiredNote ({ authority, models, noteId, previous, epoch }) {
  let note
  return authority.recoverRetired(noteId, previous, epoch, {
    load: async transaction => {
      note = await models.Note.findByPk(noteId, { transaction, lock: transaction.LOCK.UPDATE })
      if (!note) throw new Error('Note missing during journal recovery')
      return { content: note.content, authorship: note.authorship }
    },
    updateAuthorship: models.Note.updateAuthorshipByOperation,
    persist: async (result, transaction) => {
      await note.update({ content: result.content, title: models.Note.parseNoteTitle(result.content), authorship: result.authorship, lastchangeuserId: result.lastChange.authorId, lastchangeAt: new Date(result.lastChange.timestamp) }, { transaction })
    }
  })
}

exports.recoverRetiredNote = recoverRetiredNote
