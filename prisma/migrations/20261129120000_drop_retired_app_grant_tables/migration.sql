-- #5446 (the contract step of #5404; hrn:node:hadronmemory.com:specs:cor:acl:140:02, hrn:node:hadronmemory.com:specs:cor:agt:010:01):
-- the deprecation window of the retired unsigned-grant doors has ended (hadron-cli v0.63.0, carrying hadron-cli#3319, no longer calls
-- them), so the four tables they wrote go, with their trigger functions:
--   app_memory_write_grants, app_memory_write_grant_events       (the unsigned App write grant of ruling 0083, #2484)
--   app_automation_read_grants, app_automation_read_grant_events (the unsigned per-automation read grant of #2883)
-- #5404's `20261128090000_drop_unsigned_app_grants` emptied them, and no server since then reads or writes them. A row in them now
-- could only be one an image older than #5404 wrote during that deploy's blue/green overlap, which nothing reads; it is dropped with
-- the table. The production count of the four tables is read before the ready call (#5446 gate, its own register grant).
--
-- DROP TABLE takes an ACCESS EXCLUSIVE lock (#5455 item 1). `lock_timeout` bounds the wait to 5 s: it is set with
-- `set_config('lock_timeout', '5s', true)` INSIDE the block, the same as `SET LOCAL lock_timeout = '5s'`, so it holds however the
-- migration runner sends the file (a separate `SET LOCAL` outside a transaction block would be a silent no-op). If a lock is not granted in time
-- (an older image still holding one), the migration refuses with SQLSTATE HDPRF (#3770): boot marks it rolled back, logs
-- `db.migration.refused_preflight`, serves the schema that exists (nothing reads these tables) and retries at the next boot. A lock
-- timeout must never be a plain failure, which would stop boot and crash-loop on P3009 (#3236). The block is all or nothing: a
-- refusal drops nothing.
--
-- No CASCADE: nothing references these tables, and if that ever changes the DROP fails loudly instead of dropping a dependant.
-- IF EXISTS everywhere, so a database where a table is already gone (a dev database pushed from the new schema) still applies.
DO $drop5446$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  DROP TABLE IF EXISTS
    app_automation_read_grant_events,
    app_automation_read_grants,
    app_memory_write_grant_events,
    app_memory_write_grants;
  DROP FUNCTION IF EXISTS hadron_guard_app_memory_write_grant();
  DROP FUNCTION IF EXISTS hadron_append_only_app_memory_write_grant_event();
  DROP FUNCTION IF EXISTS hadron_guard_app_automation_read_grant();
  DROP FUNCTION IF EXISTS hadron_append_only_app_automation_read_grant_event();
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION '#5446: a lock on the retired App grant tables was not granted within 5 s; refusing so the next boot retries'
    USING ERRCODE = 'HDPRF';
END
$drop5446$;
