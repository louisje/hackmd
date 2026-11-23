'use strict'

const { validateFrozenAcks } = require('./writeFenceAck')

// In-memory orchestration simulator. NOT a distributed lock or snapshot fence.
// Production requires a durable lease, fenced membership and external writers.
class WriteFenceController {
  constructor (nodes) {
    if (!Array.isArray(nodes) || !nodes.length) throw new TypeError('nodes required')
    this.nodes = nodes
    this.state = 'idle'
    this.epoch = 0
    this.current = null
  }

  status () {
    return { state: this.state, epoch: this.epoch, generation: this.current && this.current.generation }
  }

  async drain (generation) {
    if (this.state !== 'idle' || typeof generation !== 'string' || !generation) throw new Error('invalid drain request')
    this.state = 'draining'
    this.epoch++
    const epoch = this.epoch
    const targets = this.nodes.map(node => ({ podUID: node.podUID, processBootID: node.processBootID }))
    this.current = { generation, epoch, targets }
    // Initiate all drains before waiting. A failed node does not authorize
    // resuming the others; leave the whole attempt fail-closed.
    const results = await Promise.allSettled(this.nodes.map(node => Promise.resolve().then(() => node.runtime.drain(generation))))
    const acks = results.map((result, i) => {
      if (result.status !== 'fulfilled') return null
      const node = this.nodes[i]
      const gate = result.value.gate
      return {
        generation,
        epoch,
        podUID: node.podUID,
        processBootID: node.processBootID,
        phase: gate.phase,
        activeWrites: gate.activeWrites,
        persistenceErrors: gate.persistenceErrors,
        unresolvedErrors: gate.unresolvedErrors,
        dirty: result.value.dirty,
        revision: result.value.revision
      }
    })
    // Detect identity changes during the async drain. The real controller
    // must query authoritative membership rather than trusting these fields.
    const stable = this.nodes.length === targets.length && this.nodes.every((node, i) =>
      node.podUID === targets[i].podUID && node.processBootID === targets[i].processBootID)
    if (!stable || !validateFrozenAcks(targets, acks, generation, epoch)) {
      this.state = 'failed'
      throw new Error('distributed drain failed; manual reconciliation required')
    }
    this.state = 'frozen'
    return { generation, epoch, acks, simulationOnly: true }
  }

  resume (generation) {
    if (this.state !== 'frozen' || !this.current || generation !== this.current.generation) throw new Error('invalid distributed resume')
    // Validate every participant before allowing the first writer to resume.
    // This reduces predictable partial failures, but is NOT an atomic commit:
    // a node can still crash or change state after preflight.
    try {
      const targets = this.current.targets
      if (this.nodes.length !== targets.length || this.nodes.some((node, i) =>
        node.podUID !== targets[i].podUID || node.processBootID !== targets[i].processBootID)) {
        throw new Error('membership changed before resume')
      }
      for (const node of this.nodes) node.runtime.prepareResume(generation)
    } catch (err) {
      this.state = 'failed'
      throw err
    }
    this.state = 'resuming'
    try {
      for (const node of this.nodes) node.runtime.resume(generation)
    } catch (err) {
      this.state = 'failed'
      throw err
    }
    this.state = 'idle'
    this.current = null
    return this.status()
  }
}

exports.WriteFenceController = WriteFenceController
