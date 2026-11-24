/* eslint-env mocha */
'use strict'
const assert = require('assert')
const { loadListenerConfig } = require('../lib/writeFenceListener')
describe('production transport configuration', () => {
  it('is disabled by default and requires durable fence', () => {
    assert.strictEqual(loadListenerConfig({}), null)
    assert.throws(() => loadListenerConfig({ CMD_WRITE_FENCE_TRANSPORT: 'true' }), /requires durable/)
  })
  it('requires explicit port and all credential files', () => {
    const env = { CMD_WRITE_FENCE_TRANSPORT: 'true', CMD_DURABLE_WRITE_FENCE: 'true' }
    assert.throws(() => loadListenerConfig(env), /port/)
    env.HACKMD_WRITE_FENCE_PORT = '9443'
    assert.throws(() => loadListenerConfig(env), /file/)
    for (const name of ['KEY', 'CERT', 'CA', 'CONTROLLERS']) env['HACKMD_WRITE_FENCE_' + name + '_FILE'] = name
    const read = name => Buffer.from(name === 'CONTROLLERS' ? '[["fingerprint","owner"]]' : name)
    const config = loadListenerConfig(env, read)
    assert.strictEqual(config.port, 9443)
    assert.strictEqual(config.controllerCertificates.get('fingerprint'), 'owner')
    assert.throws(() => loadListenerConfig(env, () => Buffer.from('[["x","a"],["x","b"]]')), /duplicate/)
  })
})
