'use strict'
const { WriteFenceStore } = require('./writeFenceStore')
const { WriteFencePostgresAdapter } = require('./writeFencePostgresAdapter')
const { WriteFencePostgresMembership } = require('./writeFencePostgresMembership')
const { WriteFencePostgresLeaseAdapter } = require('./writeFencePostgresLeaseAdapter')
const { WriteFenceLease } = require('./writeFenceLease')
const { createWriteFenceControlRuntime } = require('./writeFenceControlRuntime')
const { createRemoteDurableController } = require('./writeFenceTransportFactory')

async function createController ({ sequelize, owner, discoverOrigins, tls, ttlMs = 30000, intervalMs = 10000, timeoutMs = 60000 }) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= ttlMs) throw new Error('invalid heartbeat interval')
  const store = new WriteFenceStore(new WriteFencePostgresAdapter(sequelize))
  const membership = new WriteFencePostgresMembership(sequelize)
  const leaseAdapter = new WriteFencePostgresLeaseAdapter(sequelize)
  const lease = new WriteFenceLease(leaseAdapter)
  const control = createWriteFenceControlRuntime(lease, store, owner, ttlMs, intervalMs)
  const controller = await createRemoteDurableController({ control, membership, discoverOrigins, tls, timeoutMs })
  controller.verifyFrozen = async (generation, epoch) => {
    const { inspectWriteFenceRelease } = require('./writeFenceReleaseGuard')
    const before = control.status().lease
    if (!await leaseAdapter.authorize(before)) throw new Error('controller lease expired')
    await inspectWriteFenceRelease(control, controller.participants, membership, generation, epoch)
    const after = control.status().lease
    if (before.owner !== after.owner || before.token !== after.token || !await leaseAdapter.authorize(after)) throw new Error('controller lease lost')
    return true
  }
  return controller
}

exports.createController = createController
