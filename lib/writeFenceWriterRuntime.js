'use strict'

const { WriteFenceStartupGuard } = require('./writeFenceStartupGuard')
const { WriteFencePostgresWriter } = require('./writeFencePostgresWriter')

// Explicit opt-in writer runtime. No production wiring or automatic fallback.
// Each PostgreSQL mutation must use the supplied transaction; a bootstrap
// epoch is not itself authorization to write.
class WriteFenceWriterRuntime {
  constructor (store, sequelize, identity = null) {
    this.guard = new WriteFenceStartupGuard(store)
    this.writer = new WriteFencePostgresWriter(sequelize, identity)
  }

  status () {
    return this.guard.status()
  }

  async verify (expectedEpoch) {
    return this.guard.verify(expectedEpoch)
  }

  block () {
    this.guard.block()
  }

  observedEpoch () {
    if (!this.guard.canStartWriters()) throw new Error('writer fence not verified')
    return this.guard.status().epoch
  }

  async run (operation) {
    if (typeof operation !== 'function') throw new TypeError('operation required')
    const epoch = this.observedEpoch()
    const version = this.guard.version
    try {
      return await this.writer.run(epoch, async transaction => {
        if (!this.guard.canStartWriters() || this.guard.status().epoch !== epoch || this.guard.version !== version) {
          throw new Error('writer fence interrupted')
        }
        const result = await operation(transaction)
        // Recheck before commit: a local block or new verification during an
        // awaited callback must roll back rather than commit a stale write.
        if (!this.guard.canStartWriters() || this.guard.status().epoch !== epoch || this.guard.version !== version) {
          throw new Error('writer fence interrupted before commit')
        }
        return result
      })
    } catch (err) {
      if (this.guard.version === version) this.guard.block()
      throw err
    }
  }

  async verifyTransaction (transaction) {
    const epoch = this.observedEpoch()
    const version = this.guard.version
    try {
      await this.writer.verifyTransaction(epoch, transaction)
      if (!this.guard.canStartWriters() || this.guard.status().epoch !== epoch || this.guard.version !== version) {
        throw new Error('writer fence interrupted')
      }
      return epoch
    } catch (err) {
      if (this.guard.version === version) this.guard.block()
      throw err
    }
  }
}

exports.WriteFenceWriterRuntime = WriteFenceWriterRuntime
