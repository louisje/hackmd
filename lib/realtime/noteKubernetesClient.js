'use strict'
const https = require('https')
const fs = require('fs')
const { isIP } = require('net')

function createPodInventoryClient ({ namespace, selector, host, port = 443, ca, readToken, timeoutMs = 3000, request = https.request }) {
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(namespace || '') || !selector || !host || !ca || typeof readToken !== 'function' || !Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('invalid Kubernetes inventory configuration')
  return async ({ signal } = {}) => {
    if (signal) signal.throwIfAborted()
    const token = String(await readToken({ signal })).trim()
    if (signal) signal.throwIfAborted()
    if (!token || /\s/.test(token)) throw new Error('invalid service account token')
    return new Promise((resolve, reject) => {
      const req = request({ signal, hostname: host, port, ca, rejectUnauthorized: true, method: 'GET', path: '/api/v1/namespaces/' + namespace + '/pods?labelSelector=' + encodeURIComponent(selector), headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } }, res => {
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('Pod inventory HTTP ' + res.statusCode)) }
        const chunks = []; let size = 0
        res.on('data', chunk => {
          size += chunk.length
          if (size > 8 * 1024 * 1024) { req.destroy(new Error('Pod inventory too large')); return }
          chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { reject(err) } })
      })
      const timer = setTimeout(() => req.destroy(new Error('Pod inventory timeout')), timeoutMs)
      req.on('close', () => clearTimeout(timer))
      req.on('error', reject)
      req.end()
    })
  }
}
function inClusterPodInventory (env = process.env, directory = '/var/run/secrets/kubernetes.io/serviceaccount') {
  const host = env.KUBERNETES_SERVICE_HOST
  if (!isIP(host)) throw new Error('Kubernetes service IP required')
  return createPodInventoryClient({ namespace: env.HACKMD_POD_NAMESPACE, selector: env.HACKMD_NOTE_PEER_SELECTOR, host, port: Number(env.KUBERNETES_SERVICE_PORT_HTTPS || 443), ca: fs.readFileSync(directory + '/ca.crt'), readToken: ({ signal }) => fs.promises.readFile(directory + '/token', { signal }) })
}
exports.createPodInventoryClient = createPodInventoryClient
exports.inClusterPodInventory = inClusterPodInventory
