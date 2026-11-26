/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { bindRemoteRequest, createRemoteSocketGuard, getRemoteContext } = require('../../lib/realtime/noteRemoteSocket')
describe('remote Socket.IO admission', () => {
  const context = { noteId: 'note-a', generation: '1', epoch: 7 }
  const guard = (verifyOwner = async () => true) => createRemoteSocketGuard({ parseNoteId: async socket => socket.noteId, verifyOwner })
  const run = (middleware, socket) => new Promise((resolve, reject) => middleware(socket, err => err ? reject(err) : resolve()))
  it('preserves ordinary socket admission and ignores spoofed headers', async () => {
    const request = { headers: { 'x-peer-note': 'note-a' } }
    await run(guard(async () => { throw Error('unexpected') }), { request })
    assert.equal(getRemoteContext(request), undefined)
  })
  it('binds an admitted request to its exact Note', async () => {
    const request = {}
    bindRemoteRequest(request, context)
    await run(guard(), { request, noteId: 'note-a' })
    await assert.rejects(run(guard(), { request, noteId: 'note-b' }), /admission rejected/)
    assert.throws(() => bindRemoteRequest(request, context), /invalid/)
  })
  it('rejects stale authority and failed verification', async () => {
    const request = {}
    bindRemoteRequest(request, context)
    await assert.rejects(run(guard(async () => false), { request, noteId: 'note-a' }), /admission rejected/)
    await assert.rejects(run(guard(async () => { throw Error('database unavailable') }), { request, noteId: 'note-a' }), /admission rejected/)
  })
})
