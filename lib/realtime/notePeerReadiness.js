'use strict'
const { performance } = require('perf_hooks')

// Freshness is the age of the API observation, not the age of the Ready
// transition: a healthy Pod may have been Ready for weeks.
async function observeReadyPods (listPods, namespace, { signal, now = () => performance.now(), maxAgeMs = 3000 } = {}) {
  const started = now()
  const inventory = await listPods({ signal })
  const fresh = () => {
    const age = now() - started
    return !(signal && signal.aborted) && Number.isFinite(age) && age >= 0 && age < maxAgeMs
  }
  if (!fresh()) throw new Error('stale peer inventory')
  if (!inventory || !Array.isArray(inventory.items) || (!inventory.metadata || !inventory.metadata.resourceVersion) || inventory.metadata.continue) throw new Error('incomplete peer inventory')
  const seen = new Set()
  const pods = inventory.items.filter(pod => {
    const uid = pod && pod.metadata && pod.metadata.uid
    if (typeof uid !== 'string' || !uid || pod.metadata.namespace !== namespace || seen.has(uid)) throw new Error('invalid peer inventory identity')
    seen.add(uid)
    const ready = ((pod.status && pod.status.conditions) || []).filter(c => c.type === 'Ready')
    const containers = ((pod.status && pod.status.containerStatuses) || []).filter(c => c.name === 'codimd')
    return !pod.metadata.deletionTimestamp && pod.status && pod.status.phase === 'Running' &&
      ready.length === 1 && ready[0].status === 'True' &&
      containers.length === 1 && containers[0].ready === true &&
      Number.isFinite(Date.parse(containers[0].state && containers[0].state.running && containers[0].state.running.startedAt))
  })
  return { pods, fresh }
}
exports.observeReadyPods = observeReadyPods
