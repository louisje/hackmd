'use strict'

// Catalog checks shared with the restore-side contract. No runtime DDL.
async function verifyRotationSchema (db) {
  const [rows] = await db.query(`SELECT
    to_regclass('hackmd_realtime_peer_rotation') IS NOT NULL AS present,
    EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=to_regclass('hackmd_write_fence')
      AND t.tgname='hackmd_guard_peer_rotation' AND NOT t.tgisinternal
      AND t.tgenabled IN ('O','A') AND t.tgtype=19
      AND t.tgfoid=to_regprocedure('hackmd_guard_peer_rotation()')
      AND pg_get_triggerdef(t.oid) LIKE '%BEFORE UPDATE OF phase, epoch ON%') AS guarded,
    (SELECT count(*)=5 FROM pg_attribute WHERE attrelid=to_regclass('hackmd_realtime_peer_rotation')
      AND attnum>0 AND NOT attisdropped AND attnotnull AND
      (attname,atttypid) IN (('id','integer'::regtype),('pod_uid','text'::regtype),
      ('boot_id','text'::regtype),('epoch','bigint'::regtype),('reserved_at','timestamptz'::regtype))) AS columns,
    EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('hackmd_realtime_peer_rotation')
      AND attnum>0 AND NOT attisdropped AND attname='container_id' AND atttypid='text'::regtype) AS container_identity,
    EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('hackmd_realtime_peer_rotation')
      AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (id)') AS pk,
    EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('hackmd_realtime_peer_rotation')
      AND contype='c' AND convalidated AND pg_get_constraintdef(oid)='CHECK ((id = 1))') AS singleton,
    EXISTS(SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
      WHERE d.adrelid=to_regclass('hackmd_realtime_peer_rotation') AND a.attname='reserved_at'
      AND pg_get_expr(d.adbin,d.adrelid)='clock_timestamp()') AS timestamp,
    EXISTS(SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('hackmd_guard_peer_rotation()')
      AND regexp_replace(prosrc,'[[:space:]]+','','g') =
      'BEGINIFOLD.phase=''open''AND(NEW.phase<>''open''ORNEW.epoch<>OLD.epoch)ANDEXISTS(SELECT1FROMhackmd_realtime_peer_rotationWHEREid=1)THENRAISEEXCEPTION''peerrotationreservationactive'';ENDIF;RETURNNEW;END;') AS body`)
  if (rows.length !== 1 || !['present', 'guarded', 'columns', 'container_identity', 'pk', 'singleton', 'timestamp', 'body'].every(key => rows[0][key] === true)) throw new Error('incomplete or disabled rotation schema')
}

exports.verifyRotationSchema = verifyRotationSchema
