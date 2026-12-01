#!/usr/bin/env node
'use strict'

const https = require('https')
const { readFile } = require('fs').promises
const { generateKeyPairSync } = require('crypto')

async function main () {
  const { podUID, processBootID } = JSON.parse(process.argv[2])
  const env = process.env
  const endpoint = new URL(env.HACKMD_NOTE_PEER_ISSUER_URL)
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/v1/note-peer/issue') {
    throw new Error('invalid issuer endpoint')
  }

  const [ca, token] = await Promise.all([
    readFile(env.HACKMD_NOTE_PEER_ISSUER_CA_FILE),
    readFile(env.HACKMD_NOTE_PEER_ISSUER_TOKEN_FILE, 'utf8')
  ])
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  const body = JSON.stringify({ podUID, processBootID, publicKey })
  const cert = await new Promise((resolve, reject) => {
    const request = https.request(endpoint, {
      ca,
      rejectUnauthorized: true,
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token.trim(), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error('issuer HTTP ' + response.statusCode))
        return
      }
      let data = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        data += chunk
        if (data.length > 16384) request.destroy(new Error('issuer response too large'))
      })
      response.on('error', reject)
      response.on('end', () => {
        try {
          const result = JSON.parse(data)
          if (typeof result.cert !== 'string') throw new Error('missing leaf')
          resolve(result.cert)
        } catch (err) { reject(err) }
      })
    })
    const timer = setTimeout(() => request.destroy(new Error('issuer request timeout')), 8000)
    request.on('error', reject)
    request.on('close', () => clearTimeout(timer))
    request.end(body)
  })
  process.stdout.write(JSON.stringify({ key: privateKey, cert }))
}

main().catch(() => {
  process.stderr.write('Note peer boot issuance failed\n')
  process.exitCode = 1
})
