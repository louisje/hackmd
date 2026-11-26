'use strict'

// Explicit capability, not ambient async context. Only the coordinator owns
// the scope; callers receive a revocable transaction runner for drain work.
function createDrainScope (writer, epoch, generation, isDraining) {
  if (!writer || typeof writer.verifyDrainTransaction !== 'function' ||
      !writer.sequelize || !Number.isSafeInteger(epoch) || epoch < 0 ||
      typeof generation !== 'string' || !generation || typeof isDraining !== 'function') throw new TypeError('invalid drain scope')
  let closed = false
  const pending = new Set()
  let failure
  const check = () => {
    if (closed || !isDraining(generation)) throw new Error('drain scope inactive')
  }
  const run = operation => {
    if (typeof operation !== 'function') return Promise.reject(new TypeError('operation required'))
    const task = Promise.resolve().then(() => {
      check()
      return writer.sequelize.transaction(async transaction => {
        check()
        await writer.verifyDrainTransaction(epoch, generation, transaction)
        check()
        const result = await operation(transaction)
        check()
        return result
      })
    })
    pending.add(task)
    task.then(() => pending.delete(task), err => {
      pending.delete(task)
      if (!failure) failure = err
    })
    return task
  }
  return Object.freeze({
    run,
    epoch,
    generation,
    async finish () {
      closed = true
      await Promise.allSettled(Array.from(pending))
      if (failure) throw failure
    },
    revoke () { closed = true }
  })
}

exports.createDrainScope = createDrainScope
