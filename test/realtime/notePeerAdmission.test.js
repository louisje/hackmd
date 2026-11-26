/* eslint-env mocha */
'use strict'
const assert = require('assert').strict
const { createNotePeerAdmission } = require('../../lib/realtime/notePeerAdmission')
describe('Note peer admission', () => {
  const source = { podUID: 'a', processBootID: 'a1' }
  const target = { podUID: 'b', processBootID: 'b1' }
  const certificate = { fingerprint256: Array(32).fill('AB').join(':') }
  const request = { source, target, noteId: '26000000-0000-4000-8000-000000000028', epoch: 7, generation: '1' }
  const make = (overrides = {}) => createNotePeerAdmission({ identity: target, certificates: new Map([[certificate.fingerprint256, source]]), authority: { resolveOwner: async () => ({ ...target, generation: '1' }) }, membership: { list: async () => [source, target] }, observedEpoch: () => 7, ...overrides })
  it('admits only the exact bound live peer and authority', async () => {
    assert.deepEqual(await make()(certificate, request), { noteId: request.noteId, epoch: 7, generation: '1', source })
  })
  it('rejects unknown certificates and spoofed or replacement boots', async () => {
    await assert.rejects(make()({}, request), /identity mismatch/)
    await assert.rejects(make()(certificate, { ...request, source: { ...source, processBootID: 'a2' } }), /identity mismatch/)
    await assert.rejects(make()(certificate, { ...request, target: { ...target, processBootID: 'b2' } }), /identity mismatch/)
  })
  it('rejects retired members, stale generation and epoch', async () => {
    await assert.rejects(make({ membership: { list: async () => [target] } })(certificate, request), /membership unavailable/)
    await assert.rejects(make()(certificate, { ...request, generation: '2' }), /authority changed/)
    await assert.rejects(make()(certificate, { ...request, epoch: 6 }), /route invalid/)
  })
})
