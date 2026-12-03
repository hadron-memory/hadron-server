-- #5607 (usage retention S2): fold `read` usage events older than 90 days into daily per-node counts. Expand only:
-- two new tables, one index, a CREATE OR REPLACE of the rollup's delete function and a delete trigger on users (the same text as
-- prisma/usage-read-fold-invariants.sql, which ends this file verbatim). No row of an existing table is read or changed.

-- CreateTable
CREATE TABLE "usage_node_read_days" (
    "id" BIGSERIAL NOT NULL,
    "memory_id" TEXT,
    "node_loc" TEXT,
    "node_id" TEXT,
    "day" DATE NOT NULL,
    "reads" BIGINT NOT NULL,

    CONSTRAINT "usage_node_read_days_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_read_fold_state" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "folded_before" TIMESTAMP(3),

    CONSTRAINT "usage_read_fold_state_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "usage_node_read_days_memory_id_node_loc_idx" ON "usage_node_read_days"("memory_id", "node_loc");

-- The state row: nothing folded yet.
INSERT INTO "usage_read_fold_state" ("id", "folded_before") VALUES (1, NULL) ON CONFLICT ("id") DO NOTHING;

-- #5607 (usage retention S2; Holger's option 3 on #1443): fold `read` usage events older than 90 days into daily
-- per-node counts. One source, shared verbatim with migration 20261202170000_usage_read_fold (pinned by
-- src/test/migrations/usageReadFold5607.test.ts); post-push.sql includes it AFTER usage-activity-rollup-invariants.sql,
-- whose delete function it replaces.
--
-- One row per (memory_id, node_loc, node_id, day) with nulls equal and a null kept apart from '' (NULLS NOT DISTINCT,
-- PostgreSQL 15+; a COALESCE key made the two collide, blind seat on PR #5951). Prisma cannot model NULLS NOT DISTINCT,
-- so it lives here; the fold's upsert names the same columns in its ON CONFLICT.
CREATE UNIQUE INDEX IF NOT EXISTS usage_node_read_days_key
  ON usage_node_read_days (memory_id, node_loc, node_id, day) NULLS NOT DISTINCT;

-- The usage-activity rollup's delete function (usage-activity-rollup-invariants.sql, never edited), with ONE change:
-- while the transaction-local setting hadron.usage_fold is 'on', a deleted `read` row is NOT subtracted from the cells.
-- Only the fold sets it (SET LOCAL, in the transaction that also writes the daily counts), so the per-user and
-- per-memory 15-minute cells keep the reads the fold moved out of usage_events. Every other delete, and a deleted
-- `write` row even with the setting on, nets the cells exactly as before.
-- SET search_path is stated here because CREATE OR REPLACE without it resets the pin #5096's sweep gave the function.
CREATE OR REPLACE FUNCTION hadron_usage_rollup_after_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE floor_cell timestamp := hadron_usage_rollup_floor();
DECLARE folding boolean := COALESCE(current_setting('hadron.usage_fold', true), '') = 'on';
BEGIN
  IF floor_cell IS NULL THEN RETURN NULL; END IF;
  INSERT INTO usage_activity_cells (scope_kind, scope_id, cell, reads, writes)
  SELECT d.k, d.sid, d.cell, d.r, d.w FROM (
    SELECT s.k, s.sid, hadron_usage_cell(o.created_at) AS cell,
           -sum((o.type = 'read')::int)::bigint AS r, -sum((o.type = 'write')::int)::bigint AS w
    FROM old_rows o
    CROSS JOIN LATERAL (VALUES ('user', o.user_id), ('memory', o.memory_id)) AS s(k, sid)
    WHERE o.type IN ('read', 'write') AND o.deleted_at IS NULL AND s.sid IS NOT NULL
      AND NOT (folding AND o.type = 'read')
      AND hadron_usage_cell(o.created_at) >= floor_cell
    GROUP BY s.k, s.sid, hadron_usage_cell(o.created_at)
  ) d ORDER BY d.k, d.sid, d.cell
  ON CONFLICT (scope_kind, scope_id, cell) DO UPDATE
    SET reads = usage_activity_cells.reads + EXCLUDED.reads, writes = usage_activity_cells.writes + EXCLUDED.writes;
  RETURN NULL;
END $$;

-- A hard delete of a user row (#5607 scope addendum, Xenophon 2026-12-02; product account deletion soft-deletes and
-- keeps the row, so it does not reach this): a folded read has no usage_events row left for the foreign-key action
-- (SET NULL) to net, so the deleted user's per-user cells would keep their id and timeline. This
-- statement trigger deletes every user-scope cell of the deleted ids. It runs after the FK actions of the same
-- statement have netted the live rows, so the end state is no cell for an erased user, folded or not, by whatever path
-- the user row was deleted.
CREATE OR REPLACE FUNCTION hadron_usage_rollup_after_user_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM usage_activity_cells c USING old_users o WHERE c.scope_kind = 'user' AND c.scope_id = o.id;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS users_usage_rollup_delete ON users;
CREATE TRIGGER users_usage_rollup_delete
  AFTER DELETE ON users
  REFERENCING OLD TABLE AS old_users
  FOR EACH STATEMENT EXECUTE FUNCTION hadron_usage_rollup_after_user_delete();
