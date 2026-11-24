'use strict'

const { isIP } = require('net')

// The injected listPods must return a complete authenticated namespace/selector
// snapshot. Kubernetes locates a Pod; PostgreSQL supplies its process boot ID.
function createKubernetesOriginResolver ({ listPods, namespace, port }) {
  if (typeof listPods !== 'function' || typeof namespace !== 'string' || !namespace ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('invalid Pod discovery configuration')
  return async members => {
    const result = await listPods()
    if (!result || !Array.isArray(result.items) || !result.metadata ||
        typeof result.metadata.resourceVersion !== 'string' || !result.metadata.resourceVersion ||
        result.metadata.continue) throw new Error('complete Pod inventory required')
    const pods = new Map()
    const addresses = new Set()
    for (const pod of result.items) {
      const metadata = pod && pod.metadata
      if (!metadata || metadata.namespace !== namespace || typeof metadata.uid !== 'string' ||
          !metadata.uid || pods.has(metadata.uid)) throw new Error('invalid Pod inventory identity')
      pods.set(metadata.uid, pod)
    }
    const origins = new Map()
    for (const member of members) {
      const pod = pods.get(member.podUID)
      const ip = pod && pod.status && pod.status.podIP
      if (!pod || pod.metadata.deletionTimestamp || pod.status.phase !== 'Running' ||
          !isIP(ip) || addresses.has(ip) || origins.has(member.podUID)) throw new Error('membership Pod unavailable or ambiguous')
      addresses.add(ip)
      origins.set(member.podUID, { boot: member.processBootID, origin: 'https://' + (isIP(ip) === 6 ? '[' + ip + ']' : ip) + ':' + port })
    }
    return identity => {
      const target = origins.get(identity.podUID)
      if (!target || target.boot !== identity.processBootID) throw new Error('membership identity changed')
      return target.origin
    }
  }
}

exports.createKubernetesOriginResolver = createKubernetesOriginResolver
