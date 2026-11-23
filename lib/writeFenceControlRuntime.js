'use strict'

const { WriteFenceLeaseSession } = require('./writeFenceLeaseSession')
const { WriteFenceLeaseHeartbeat } = require('./writeFenceLeaseHeartbeat')
const { WriteFenceControlSession } = require('./writeFenceControlSession')

// Explicitly wired control-plane components; not attached to the HTTP server.
// Heartbeat loss is delivered to the same fail-closed control session.
function createWriteFenceControlRuntime (lease, store, owner, ttlMs, intervalMs) {
  const session = new WriteFenceLeaseSession(lease, owner, ttlMs)
  const holder = { control: null }
  const heartbeat = new WriteFenceLeaseHeartbeat(session, intervalMs, () => holder.control.failClosed())
  holder.control = new WriteFenceControlSession(session, store, heartbeat)
  return holder.control
}

exports.createWriteFenceControlRuntime = createWriteFenceControlRuntime
