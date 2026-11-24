'use strict'

// Local resume after an independently authorized durable complete transition.
// This helper does not authorize that transition or expose a remote endpoint.
function createDurableResume (local, writer, sessionStore) {
  let pending = false
  return async function resume (generation, epoch) {
    if (pending) throw new Error('resume already pending')
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError('valid resume epoch required')
    pending = true
    try {
      local.prepareResume(generation)
      const verified = await writer.verify()
      if (verified.phase !== 'verified' || verified.epoch !== epoch) throw new Error('resume epoch mismatch')
      // No asynchronous gap between the local admission transition and timer restart.
      const status = local.resume(generation)
      sessionStore.startExpiringSessions()
      return status
    } catch (err) {
      writer.block()
      sessionStore.stopExpiringSessions()
      throw err
    } finally {
      pending = false
    }
  }
}

exports.createDurableResume = createDurableResume
