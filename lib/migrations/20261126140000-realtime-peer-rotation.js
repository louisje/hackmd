'use strict'

module.exports = {
  async up (queryInterface) {
    const db = queryInterface.sequelize
    if (db.getDialect() !== 'postgres') return
    await db.transaction(async transaction => {
      await db.query(`CREATE TABLE IF NOT EXISTS hackmd_realtime_peer_rotation (
      id integer PRIMARY KEY CHECK (id = 1),
      pod_uid text NOT NULL,
      boot_id text NOT NULL,
      epoch bigint NOT NULL,
      reserved_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`, { transaction })
      await db.query(`CREATE OR REPLACE FUNCTION hackmd_guard_peer_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.phase = 'open' AND (NEW.phase <> 'open' OR NEW.epoch <> OLD.epoch)
            AND EXISTS (SELECT 1 FROM hackmd_realtime_peer_rotation WHERE id=1) THEN
            RAISE EXCEPTION 'peer rotation reservation active';
          END IF;
          RETURN NEW;
        END;
      $$;
      DROP TRIGGER IF EXISTS hackmd_guard_peer_rotation ON hackmd_write_fence;
      CREATE TRIGGER hackmd_guard_peer_rotation BEFORE UPDATE OF phase, epoch ON hackmd_write_fence
        FOR EACH ROW EXECUTE FUNCTION hackmd_guard_peer_rotation()`, { transaction })
    })
  },
  async down (queryInterface) {
    if (queryInterface.sequelize.getDialect() === 'postgres') throw new Error('peer rotation removal requires offline reconciliation')
  }
}
