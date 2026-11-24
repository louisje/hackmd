'use strict'

// Database-only writer fence. The callback MUST execute all its PostgreSQL
// mutations through the supplied transaction. The shared row lock prevents a
// controller's UPDATE of the fence from overtaking an admitted DB transaction.
// This does not protect filesystem, object storage or other databases.
class WriteFencePostgresWriter {
  constructor (sequelize, identity = null) {
    if (!sequelize || typeof sequelize.transaction !== 'function' ||
        typeof sequelize.query !== 'function' || sequelize.getDialect() !== 'postgres') {
      throw new TypeError('PostgreSQL Sequelize instance required')
    }
    this.sequelize = sequelize
    if (identity && (!identity.podUID || !identity.processBootID)) throw new TypeError('valid writer identity required')
    this.identity = identity && Object.freeze({ podUID: identity.podUID, processBootID: identity.processBootID })
  }

  async verifyTransaction (observedEpoch, transaction) {
    return this.verifyPhaseTransaction(observedEpoch, transaction, 'open', null)
  }

  // Internal persistence primitive only; never expose through normal writer
  // admission. Caller must establish local drain scope and work provenance.
  async verifyDrainTransaction (epoch, generation, transaction) {
    if (!this.identity || typeof generation !== 'string' || !generation) throw new Error('drain identity and generation required')
    return this.verifyPhaseTransaction(epoch, transaction, 'draining', generation)
  }

  async verifyPhaseTransaction (observedEpoch, transaction, phase, generation) {
    if (!Number.isSafeInteger(observedEpoch) || observedEpoch < 0 || !transaction) {
      throw new TypeError('valid epoch and transaction required')
    }
    const [rows] = await this.sequelize.query(
      'SELECT epoch, phase, generation FROM hackmd_write_fence WHERE id = 1 FOR SHARE',
      { transaction }
    )
    // PostgreSQL BIGINT is normally returned as a decimal string. Reject
    // malformed, rounded or coerced values rather than trusting Number().
    const rawEpoch = rows.length === 1 && rows[0].epoch
    const validEpoch = (typeof rawEpoch === 'string' && /^(0|[1-9][0-9]*)$/.test(rawEpoch)) ||
      (typeof rawEpoch === 'number' && Number.isSafeInteger(rawEpoch) && rawEpoch >= 0)
    const storedEpoch = validEpoch ? Number(rawEpoch) : NaN
    if (rows.length !== 1 || rows[0].phase !== phase || (phase === 'draining' && rows[0].generation !== generation) ||
        !Number.isSafeInteger(storedEpoch) || storedEpoch !== observedEpoch) {
      throw new Error('persistent write fence closed or epoch changed')
    }
    if (this.identity) {
      const [members] = await this.sequelize.query('SELECT pod_uid FROM hackmd_write_fence_members WHERE pod_uid=:podUID AND boot_id=:processBootID FOR SHARE', { replacements: this.identity, transaction })
      if (members.length !== 1) throw new Error('writer membership revoked or unknown')
    }
  }

  async run (observedEpoch, operation) {
    if (!Number.isSafeInteger(observedEpoch) || observedEpoch < 0 || typeof operation !== 'function') {
      throw new TypeError('valid epoch and operation required')
    }
    return this.sequelize.transaction(async transaction => {
      // The lock remains held through callback commit/rollback.
      await this.verifyTransaction(observedEpoch, transaction)
      return operation(transaction)
    })
  }
}

exports.WriteFencePostgresWriter = WriteFencePostgresWriter
