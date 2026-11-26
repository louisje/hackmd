'use strict'
const { WriteFencePostgresWriter } = require('../writeFencePostgresWriter')
const valid = fingerprint => typeof fingerprint === 'string' && /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)

class NotePeerCertificates {
  constructor (db, identity) {
    this.db = db
    this.writer = new WriteFencePostgresWriter(db, identity)
  }

  // Trusted local provisioning only. Never register a fingerprint supplied by
  // a remote peer. Tombstones prevent reuse by a different process boot.
  async register (fingerprint, epoch) {
    if (!valid(fingerprint)) throw new TypeError('invalid peer fingerprint')
    const replacements = { fingerprint, ...this.writer.identity }
    return this.writer.run(epoch, async transaction => {
      await this.db.query('INSERT INTO hackmd_realtime_peer_certificates (fingerprint,pod_uid,boot_id) VALUES (:fingerprint,:podUID,:processBootID) ON CONFLICT DO NOTHING', { replacements, transaction })
      const [rows] = await this.db.query('SELECT 1 FROM hackmd_realtime_peer_certificates WHERE fingerprint=:fingerprint AND pod_uid=:podUID AND boot_id=:processBootID', { replacements, transaction })
      if (rows.length !== 1) throw new Error('peer certificate already bound to another boot')
    })
  }

  async resolve (identity, epoch) {
    return this.writer.run(epoch, async transaction => {
      const [rows] = await this.db.query('SELECT c.fingerprint FROM hackmd_realtime_peer_certificates c JOIN hackmd_write_fence_members m ON m.pod_uid=c.pod_uid AND m.boot_id=c.boot_id WHERE c.pod_uid=:podUID AND c.boot_id=:processBootID', { replacements: identity, transaction })
      if (rows.length !== 1 || !valid(rows[0].fingerprint)) throw new Error('live peer certificate unavailable')
      return rows[0].fingerprint
    })
  }
}
exports.NotePeerCertificates = NotePeerCertificates
