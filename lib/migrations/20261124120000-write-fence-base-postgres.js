'use strict'

// Keep this schema compatible with hackmd-cli/docs/write-fence-postgres.sql.
// A legacy installation has no control-plane tables. Never reset existing state.
module.exports = {
  async up (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.transaction(async transaction => {
      await db.query(`CREATE TABLE IF NOT EXISTS hackmd_write_fence (
        id smallint PRIMARY KEY CHECK (id = 1),
        revision bigint NOT NULL CHECK (revision >= 0),
        epoch bigint NOT NULL CHECK (epoch >= 0),
        phase text NOT NULL CHECK (phase IN ('open', 'draining', 'frozen', 'releasing', 'failed')),
        generation text,
        CONSTRAINT hackmd_write_fence_generation CHECK (
          (phase = 'open' AND generation IS NULL) OR
          (phase <> 'open' AND generation IS NOT NULL AND length(generation) > 0)
        )
      )`, { transaction })
      await db.query(`INSERT INTO hackmd_write_fence (id, revision, epoch, phase, generation)
        VALUES (1, 1, 0, 'open', NULL) ON CONFLICT (id) DO NOTHING`, { transaction })
      await db.query(`CREATE TABLE IF NOT EXISTS hackmd_write_fence_lease (
        id smallint PRIMARY KEY CHECK (id = 1),
        owner text,
        token bigint NOT NULL CHECK (token >= 0),
        expires_at timestamptz,
        CONSTRAINT hackmd_write_fence_lease_owner CHECK (
          (owner IS NULL AND expires_at IS NULL) OR
          (owner IS NOT NULL AND length(owner) > 0 AND expires_at IS NOT NULL)
        )
      )`, { transaction })
      await db.query(`INSERT INTO hackmd_write_fence_lease (id, owner, token, expires_at)
        VALUES (1, NULL, 0, NULL) ON CONFLICT (id) DO NOTHING`, { transaction })
    })
  },
  async down (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('Write fence removal requires offline reconciliation')
  }
}
