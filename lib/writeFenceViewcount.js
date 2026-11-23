'use strict'

// Opt-in PostgreSQL fencing for GET-triggered viewcount mutations. Until a
// verified writer runtime is explicitly installed, preserve existing behavior.
// This does not enable distributed fencing or protect other Note mutations.
let writerFence = null

function setWriterFence (runtime) {
  if (runtime !== null && (!runtime || typeof runtime.run !== 'function')) {
    throw new TypeError('writer fence runtime with run() required')
  }
  writerFence = runtime
}

async function incrementViewcount (note) {
  if (!note || typeof note.increment !== 'function') throw new TypeError('note.increment required')
  if (!writerFence) return note.increment('viewcount')
  return writerFence.run(transaction => note.increment('viewcount', { transaction }))
}

exports.setWriterFence = setWriterFence
exports.incrementViewcount = incrementViewcount
