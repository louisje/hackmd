/* eslint-env mocha */
'use strict'
const assert = require('assert')
const { fork } = require('child_process')
const path = require('path')
describe('durable shutdown process signals', function () {
  this.timeout(10000)
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGQUIT']) {
    for (const fail of [false, true]) {
      it(signal + (fail ? ' fails closed' : ' retires after flush'), async () => {
        const child = fork(path.join(__dirname, 'fixtures/writeFenceShutdownSignal.js'), [String(fail)], { silent: true })
        const events = []
        try {
          const result = await new Promise((resolve, reject) => {
            child.on('error', reject)
            child.on('message', event => {
              events.push(event)
              if (event === 'ready') child.kill(signal)
              if (event === 'closed') child.kill(signal)
            })
            child.on('exit', (code, signal) => resolve({ code, signal }))
          })
          assert.deepStrictEqual(result, { code: fail ? 1 : 0, signal: null })
          assert.deepStrictEqual(events, fail
            ? ['ready', 'closed', 'stopped', 'disconnected', 'admitted', 'error', 'exit']
            : ['ready', 'closed', 'stopped', 'disconnected', 'admitted', 'dirty', 'revision', 'retired', 'exit'])
        } finally { if (child.exitCode === null) child.kill('SIGKILL') }
      })
    }
  }
})
