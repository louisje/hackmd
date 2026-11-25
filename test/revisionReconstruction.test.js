/* eslint-env node, mocha */
'use strict'

const assert = require('assert')
const { fork } = require('child_process')
const path = require('path')
const DiffMatchPatch = require('@hackmd/diff-match-patch')

describe('revision history reconstruction worker', function () {
  this.timeout(Number(process.env.HACKMD_TEST_SUITE_TIMEOUT_MS || 10000))
  let worker
  beforeEach(() => {
    worker = fork(path.join(__dirname, '../lib/workers/dmpWorker.js'), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  })
  afterEach(() => worker.kill())
  function reconstruct (revisions, count) {
    return new Promise((resolve, reject) => {
      worker.once('error', reject)
      worker.once('message', resolve)
      worker.send({ msg: 'get revision', cacheKey: 'test', revisions, count })
    })
  }
  function chain (contents) {
    const dmp = new DiffMatchPatch()
    return contents.map((content, i) => ({
      lastContent: i === 0 ? content : '',
      content: i === contents.length - 1 ? content : '',
      length: content.length,
      authorship: [i],
      patch: i ? dmp.patch_toText(dmp.patch_make(contents[i - 1], content)) : ''
    })).reverse()
  }
  it('reconstructs every historical version including empty and Unicode content', async () => {
    const contents = ['initial', '初始文字 😀', 'prefix 初始文字 😀 suffix', '', 'final', '']
    const revisions = chain(contents)
    for (let count = 1; count <= revisions.length; count++) {
      const response = await reconstruct(revisions, count)
      assert.strictEqual(response.msg, 'check')
      assert.strictEqual(response.result.content, contents[contents.length - count])
      assert.deepStrictEqual(response.result.authorship, [contents.length - count])
    }
  })
  it('rejects a corrupted revision rather than returning partial content', async () => {
    const revisions = chain(['initial', 'changed', 'final'])
    revisions[1].length = 999
    const response = await reconstruct(revisions, 1)
    assert.strictEqual(response.msg, 'error')
    assert.match(response.error.message, /revision patch verification failed/)
    assert.match(response.error.stack, /getRevision/)
  })
})
