'use strict'

const { createPublicKey } = require('crypto')

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

function createNotePeerBootIssuer ({ namespace, serviceAccount, audience, servername, reviewToken, signLeaf }) {
  if (![namespace, serviceAccount, audience, servername].every(value => typeof value === 'string' && value.length > 0) ||
      typeof reviewToken !== 'function' || typeof signLeaf !== 'function') throw new TypeError('invalid Note peer issuer configuration')
  const username = 'system:serviceaccount:' + namespace + ':' + serviceAccount
  return async function issue ({ token, podUID, processBootID, publicKey }) {
    if (typeof token !== 'string' || !token || token.length > 16384 || /\s/.test(token) ||
        typeof podUID !== 'string' || !uuid.test(podUID) ||
        typeof processBootID !== 'string' || !uuid.test(processBootID) ||
        typeof publicKey !== 'string' || publicKey.length > 4096 ||
        !publicKey.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('invalid Note peer issuance request')

    const status = await reviewToken({ token, audiences: [audience] })
    const user = status && status.user
    const boundUIDs = user && user.extra && user.extra['authentication.kubernetes.io/pod-uid']
    if (!status || status.authenticated !== true || status.error ||
        !Array.isArray(status.audiences) || !status.audiences.includes(audience) ||
        !user || user.username !== username ||
        !Array.isArray(boundUIDs) || boundUIDs.length !== 1 || boundUIDs[0] !== podUID) {
      throw new Error('Note peer workload authentication failed')
    }

    const key = createPublicKey(publicKey)
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') {
      throw new Error('Note peer issuance requires a P-256 key')
    }

    // Kubernetes authenticates the Pod. The process chooses its own boot ID.
    // PostgreSQL binds the resulting fingerprint to that exact boot at startup.
    return signLeaf({ publicKey: key.export({ type: 'spki', format: 'pem' }), namespace, podUID, processBootID, servername })
  }
}

exports.createNotePeerBootIssuer = createNotePeerBootIssuer
