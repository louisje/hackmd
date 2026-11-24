'use strict'
const { WriteDrainGate } = require('../../lib/writeDrainGate')
const { createDurableShutdownHandler } = require('../../lib/writeFenceShutdown')
const gate = new WriteDrainGate()
const send = event => process.send(event)
const fail = process.argv[2] === 'true'
let release
gate.run(() => new Promise(resolve => { release = resolve })).catch(() => {})
const job = {
  waitForInFlight: async () => {},
  getDrainStatus: () => ({ activeDirtyNoteWrites: 0, pendingDirtyNotes: 0, activeRevisionWrites: 0, persistenceErrors: 0 })
}
const handler = createDurableShutdownHandler({
  gate,
  closeAdmission: () => send('closed'),
  stopJobs: () => send('stopped'),
  disconnectClients: () => {
    send('disconnected')
    setTimeout(() => {
      if (fail) gate.markUnresolved('author:test')
      send('admitted')
      release()
    }, 50)
  },
  dirtyJob: { ...job, flushDirtyNotes: async () => send('dirty') },
  revisionJob: { ...job, flushRevisions: async () => send('revision') },
  retire: async () => send('retired'),
  exit: code => process.send('exit', () => process.exit(code)),
  onError: () => send('error')
})
for (const signal of ['SIGTERM', 'SIGINT', 'SIGQUIT']) process.on(signal, handler)
// A real HTTP listener keeps app.js alive; emulate that lifetime here.
setInterval(() => {}, 1000)
send('ready')
