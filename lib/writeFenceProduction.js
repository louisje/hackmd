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

async function start (sequelize) {
  const writer = getRuntime(sequelize)
  if (!writer) return
  if (stopping) throw new Error('production writer stopping')
  if (!starting) {
    starting = (async () => {
      await registry.register(identity)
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

exports.getRuntime = getRuntime
exports.start = start
exports.stop = stop
