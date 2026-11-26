'use strict'

module.exports = {
  up: async function (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.query(`CREATE TABLE IF NOT EXISTS hackmd_realtime_operation_checkpoint (
      note_id uuid NOT NULL, generation bigint NOT NULL CHECK (generation > 0),
      revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
      PRIMARY KEY (note_id, generation))`)
    await db.query(`CREATE TABLE IF NOT EXISTS hackmd_realtime_operation_journal (
      note_id uuid NOT NULL, generation bigint NOT NULL CHECK (generation > 0),
      epoch bigint NOT NULL CHECK (epoch >= 0), operation_id uuid NOT NULL,
      base_revision bigint NOT NULL CHECK (base_revision >= 0),
      applied_revision bigint NOT NULL CHECK (applied_revision > base_revision),
      original_operation jsonb NOT NULL CHECK (jsonb_typeof(original_operation) = 'array'),
      operation jsonb NOT NULL CHECK (jsonb_typeof(operation) = 'array'),
      author_id uuid, receipt_principal text, authorship_timestamp bigint NOT NULL CHECK (authorship_timestamp >= 0), committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (note_id, generation, applied_revision), UNIQUE (note_id, operation_id))`)
  },
  down: async function (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('operation journal removal requires offline reconciliation')
  }
}
