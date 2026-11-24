'use strict'

// Conservative interim policy: do not orphan or silently delete notes.
// Full account deletion remains disabled until all referencing writers and
// session invalidation are coordinated.
function createFencedAccountDelete (models, runtime) {
  return async function deleteAccount (id, token) {
    return runtime.run(async transaction => {
      const user = await models.User.findOne({ where: { id }, transaction, lock: transaction.LOCK.UPDATE })
      if (!user || user.deleteToken !== token) return 'forbidden'
      // Do not allow deletion even for apparently unreferenced accounts yet:
      // legacy note/session writers can still create references concurrently.
      return 'unsupported'
    })
  }
}

exports.createFencedAccountDelete = createFencedAccountDelete
