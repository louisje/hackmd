'use strict'

const { WriteFenceWriterRuntime } = require('./writeFenceWriterRuntime')
const { WriteFenceStore } = require('./writeFenceStore')
const { WriteFencePostgresAdapter } = require('./writeFencePostgresAdapter')
const { WriteFencePostgresMembership } = require('./writeFencePostgresMembership')
const { getWriteFencePodIdentity } = require('./writeFencePodIdentity')

// Explicit deployment opt-in; never fall back after enabling the fence.
let runtime, registry, identity, starting, stopping
function getRuntime (sequelize) {
  if (runtime) return runtime
  if (process.env.CMD_DURABLE_WRITE_FENCE !== 'true') return null
  identity = getWriteFencePodIdentity()
  registry = new WriteFencePostgresMembership(sequelize)
  runtime = new WriteFenceWriterRuntime(new WriteFenceStore(new WriteFencePostgresAdapter(sequelize)), sequelize, identity)
  return runtime
}

async function start (sequelize, { peerFingerprint } = {}) {
  const writer = getRuntime(sequelize)
  if (!writer) return
  if (stopping) throw new Error('production writer stopping')
  if (!starting) {
    starting = (async () => {
      await registry.register(identity, { peerFingerprint })
      if (stopping) throw new Error('production writer stopping')
      return writer.verify()
    })()
  }
  return starting
}

// Caller must first close admission and finish local persistence.
async function stop () {
  if (!runtime) return
  if (!stopping) {
    runtime.block()
    stopping = (async () => {
      if (starting) await starting.catch(() => {})
      runtime.block()
      return registry.retire(identity)
    })()
  }
  return stopping
}

async function closeIdleConnections (sequelize) {
  const pool = sequelize && sequelize.connectionManager && sequelize.connectionManager.pool
  if (pool && typeof pool.destroyAllNow === 'function') await pool.destroyAllNow()
}

function createTransport (sequelize, drainRuntime, isStopping, onError, onReloadError) {
  const { loadListenerConfig, createListener } = require('./writeFenceListener')
  const config = loadListenerConfig()
  if (!config) return null
  const writer = getRuntime(sequelize)
  const { createProductionParticipant } = require('./writeFenceParticipantFactory')
  const { WriteFencePostgresLeaseAdapter } = require('./writeFencePostgresLeaseAdapter')
  const participant = createProductionParticipant(drainRuntime, writer.guard.store, identity, writer, isStopping, {
    onDrainStart: () => closeIdleConnections(sequelize),
    onDrainEnd: () => closeIdleConnections(sequelize)
  })
  return createListener({ config, participant, leaseAdapter: new WriteFencePostgresLeaseAdapter(sequelize), isStopping, onError, reloadConfig: loadListenerConfig, onReloadError })
}

async function verifyStartupSchema (sequelize) {
  const [rows] = await sequelize.query('SELECT name FROM "SequelizeMeta" WHERE name = :name', { replacements: { name: '20261124150000-durable-startup-schema.js' } })
  if (rows.length !== 1) throw new Error('durable startup requires completed schema migration')
  const [schema] = await sequelize.query("SELECT to_regclass('\"Sessions\"') IS NOT NULL AS sessions, to_regclass('authors_note_id_user_id') IS NOT NULL AS authors")
  if (!schema[0].sessions || !schema[0].authors) throw new Error('durable startup schema missing')
  const [authority] = await sequelize.query("SELECT to_regclass('hackmd_realtime_note_authority') IS NOT NULL AS present")
  if (!authority[0].present) throw new Error('durable startup requires Note authority migration')
  const [barrier] = await sequelize.query("SELECT to_regclass('hackmd_write_fence_drain_ready') IS NOT NULL AS present")
  if (!barrier[0].present) throw new Error('durable startup requires drain barrier migration')
  if (process.env.CMD_NOTE_PEER_ROUTING === 'true') await require('./realtime/notePeerRotationSchema').verifyRotationSchema(sequelize)
  if (process.env.CMD_NOTE_DURABLE_OT === 'true') {
    const [journal] = await sequelize.query("SELECT to_regclass('hackmd_realtime_operation_journal') IS NOT NULL AS journal, to_regclass('hackmd_realtime_operation_checkpoint') IS NOT NULL AS checkpoint")
    if (!journal[0].journal || !journal[0].checkpoint) throw new Error('durable OT requires journal migration')
  }
}

exports.verifyStartupSchema = verifyStartupSchema
exports.createTransport = createTransport
exports.getRuntime = getRuntime
exports.start = start
exports.stop = stop
