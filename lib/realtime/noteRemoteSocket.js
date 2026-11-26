'use strict'

// Only server-created request objects carry this context. Never trust a
// forwarded HTTP header or a Socket.IO query parameter as peer admission.
const contexts = new WeakMap()
function bindRemoteRequest (request, context) {
  if (!request || !context || !context.noteId || !context.generation || !Number.isSafeInteger(context.epoch) || contexts.has(request)) throw new Error('invalid remote socket context')
  contexts.set(request, Object.freeze({ ...context }))
}
function createRemoteSocketGuard ({ parseNoteId, verifyOwner }) {
  if (typeof parseNoteId !== 'function' || typeof verifyOwner !== 'function') throw new TypeError('remote socket guard dependencies required')
  return async (socket, next) => {
    const context = contexts.get(socket.request)
    if (!context) return next()
    try {
      const noteId = await parseNoteId(socket)
      if (noteId !== context.noteId || !await verifyOwner(context)) throw new Error('remote Note admission rejected')
    } catch (_) { return next(new Error('remote Note admission rejected')) }
    next()
  }
}
exports.bindRemoteRequest = bindRemoteRequest
exports.createRemoteSocketGuard = createRemoteSocketGuard
exports.getRemoteContext = request => contexts.get(request)
