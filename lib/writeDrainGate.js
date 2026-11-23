'use strict'

/**
 * Per-process write admission and in-flight accounting.
 * This is NOT a distributed fence: callers must wrap the entire persistence
 * operation, and every writer must be covered before freeze can be trusted.
 */
class WriteDrainGate {
  constructor () {
    this.phase = 'resumed'
    this.generation = null
    this.active = 0
    this.waiters = []
    this.failures = 0
    this.unresolvedErrors = new Map()
    this.admissionDepth = 0
  }

  begin (generation) {
    if (typeof generation !== 'string' || !generation) throw new TypeError('generation required')
    if (this.phase !== 'resumed') throw new Error('drain already active')
    this.phase = 'draining'
    this.generation = generation
    this.failures = 0
    return this.status()
  }

  async run (operation) {
    if (this.phase !== 'resumed') throw new Error('write drain active')
    if (typeof operation !== 'function') throw new TypeError('operation required')
    this.active++
    let task
    try {
      this.admissionDepth++
      try {
        task = operation()
      } finally {
        this.admissionDepth--
      }
      return await task
    } catch (err) {
      this.failures++
      throw err
    } finally {
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
    }
  }

  runSync (operation) {
    if (this.phase !== 'resumed') throw new Error('write drain active')
    if (typeof operation !== 'function') throw new TypeError('operation required')
    this.active++
    try {
      this.admissionDepth++
      try {
        return operation()
      } finally {
        this.admissionDepth--
      }
    } catch (err) {
      this.failures++
      throw err
    } finally {
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
    }
  }

  // Allow persistence spawned by a request admitted before begin().
  // The caller must hold a live request permit until its response finishes.
  runWithPermit (permit, operation) {
    if (!permit || !permit.active || permit.gate !== this) return Promise.reject(new Error('invalid write permit'))
    if (this.phase === 'frozen') return Promise.reject(new Error('write drain frozen'))
    this.active++
    let task
    try {
      task = Promise.resolve(operation())
    } catch (err) {
      task = Promise.reject(err)
    }
    return task.then(value => {
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
      return value
    }, err => {
      this.failures++
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
      throw err
    })
  }

  // Atomically admit and track a detached async write. The factory must
  // start its work synchronously, before begin() can close admission.
  admitDetached (operation) {
    if (this.phase !== 'resumed') return false
    if (typeof operation !== 'function') throw new TypeError('operation required')
    this.active++
    let task
    try {
      task = Promise.resolve(operation())
    } catch (err) {
      this.failures++
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
      throw err
    }
    task.then(() => {
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
    }, () => {
      this.failures++
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
    })
    task.catch(() => {})
    return true
  }

  // For asynchronous work spawned by an already-admitted synchronous mutation.
  // Registration must happen before the parent mutation returns.
  trackAdmitted (promise) {
    if (this.admissionDepth === 0) throw new Error('deferred write requires admitted parent')
    this.active++
    const task = Promise.resolve(promise)
    task.then(() => {
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
    }, () => {
      this.failures++
      this.active--
      if (this.active === 0) this.waiters.splice(0).forEach(resolve => resolve())
    })
    return task
  }

  reportPersistenceError () {
    this.failures++
  }

  markUnresolved (key) {
    if (typeof key !== 'string' || !key) throw new TypeError('unresolved error key required')
    this.unresolvedErrors.set(key, true)
  }

  resolveUnresolved (key) {
    if (this.phase !== 'draining') throw new Error('resolution requires draining phase')
    return this.unresolvedErrors.delete(key)
  }

  async waitForIdle (timeoutMs) {
    if (this.active === 0) return
    if (timeoutMs == null) {
      await new Promise(resolve => this.waiters.push(resolve))
      return
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('positive timeout required')
    await new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      this.waiters.push(done)
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(done)
        if (index !== -1) this.waiters.splice(index, 1)
        this.reportPersistenceError()
        reject(new Error('write drain timed out with unresolved writes'))
      }, timeoutMs)
    })
  }

  freeze (generation) {
    if (this.phase !== 'draining' || generation !== this.generation) throw new Error('invalid freeze generation')
    if (this.active !== 0 || this.failures !== 0 || this.unresolvedErrors.size !== 0) throw new Error('writes not safely drained')
    this.phase = 'frozen'
    return this.status()
  }

  resume (generation) {
    if (this.phase === 'resumed' || generation !== this.generation || this.active !== 0) throw new Error('invalid resume')
    this.phase = 'resumed'
    this.generation = null
    return this.status()
  }

  status () {
    return { phase: this.phase, generation: this.generation, activeWrites: this.active, persistenceErrors: this.failures, unresolvedErrors: Array.from(this.unresolvedErrors.keys()), acceptingWrites: this.phase === 'resumed' }
  }
}

exports.WriteDrainGate = WriteDrainGate
