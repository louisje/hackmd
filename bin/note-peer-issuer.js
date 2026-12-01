'use strict'

const https = require('https')
const { readFileSync } = require('fs')
const { createNotePeerBootIssuer } = require('../lib/realtime/notePeerBootIssuer')
const { createTokenReviewer, createPeerLeafSigner, createIssuanceHandler } = require('../lib/realtime/notePeerBootIssuerAdapters')

const env = process.env
const port = Number(env.HACKMD_NOTE_ISSUER_PORT || 8443)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid Note peer issuer port')

const issue = createNotePeerBootIssuer({
  namespace: env.HACKMD_NOTE_ISSUER_NAMESPACE,
  serviceAccount: env.HACKMD_NOTE_ISSUER_PEER_SERVICE_ACCOUNT,
  audience: env.HACKMD_NOTE_ISSUER_AUDIENCE,
  servername: env.HACKMD_NOTE_ISSUER_PEER_SERVER_NAME,
  reviewToken: createTokenReviewer({ host: env.KUBERNETES_SERVICE_HOST, port: Number(env.KUBERNETES_SERVICE_PORT_HTTPS || 443) }),
  signLeaf: createPeerLeafSigner({ caCert: env.HACKMD_NOTE_ISSUER_CA_CERT_FILE, caKey: env.HACKMD_NOTE_ISSUER_CA_KEY_FILE })
})

https.createServer({
  key: readFileSync(env.HACKMD_NOTE_ISSUER_TLS_KEY_FILE),
  cert: readFileSync(env.HACKMD_NOTE_ISSUER_TLS_CERT_FILE),
  requestTimeout: 5000,
  headersTimeout: 5000,
  connectionsCheckingInterval: 1000
}, createIssuanceHandler(issue)).listen(port)
