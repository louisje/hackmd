'use strict'

// One queue per Note authority. Admission covers queued and running work.
class NoteOperationQueue {
  constructor (gate) {
    this.gate = gate
    this.tail = Promise.resolve()
    this.failed = null
    this.pending = 0
  }

  submit (operation) {
    return this.gate.run(() => {
      if (this.failed) throw this.failed
      this.pending++
      const task = this.tail.then(async () => {
        if (this.failed) throw this.failed
        try {
          return await operation()
        } catch (err) {
          // A commit outcome can be ambiguous. Never continue from an
          // in-memory head that may differ from the durable journal.
          this.failed = err
          throw err
        }
      })
      this.tail = task.then(() => {}, () => {})
      return task.finally(() => { this.pending-- })
    })
  }

  async waitForIdle () {
    while (this.pending) await this.tail
  }
}

exports.NoteOperationQueue = NoteOperationQueue
