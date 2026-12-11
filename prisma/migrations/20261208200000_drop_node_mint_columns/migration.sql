-- #6254 (minting removal, slice 4 of D-2026-12-05-016): physically remove the five node mint columns
-- (minted_at, minted_by, minted_by_info, minted_rev_no, minted_hash), the constraint chk_node_mint_complete,
-- and the mint clause of chk_nodes_comment_unapproved. Minting has no spec behind it
-- (hrn:node:hadronmemory.com:specs:cor:dmo:120:00). This erases every node mint record for good: Holger's
-- word on #6254 (comment 7507543213) and the register row 'Minting removal: three answers', item 3.
--
-- contract: depends on #6253 deployed (#6271, merge 657bc6badd; alpha image 0.0.2768, tag 657bc6bad, confirmed on
-- #6254). That image and every earlier one no longer read the mint record through GraphQL, but their Prisma client
-- still SELECTs the five columns (schema.prisma kept them until this PR), and 657bc6bad's mergeUsers still rewrites
-- nodes.minted_by. So every Node read on a pre-#6254 image FAILS with P2022 from the moment this drop applies until
-- the new image serves. Safe only because the alpha deploy stops the old container before the new image migrates
-- (the #5063 PR 2 precedent, 20261125030000; coordinator ruling, team chat #147185).
--
-- HDPRF refusal (gate, GAPS delta 4): refuses only while a view or rule, a trigger, or a function still reads a
-- mint column (looked up in the catalog). It refuses nothing on data: Holger accepted the data loss. Boot then marks
-- this migration rolled back and serves the schema that exists (the columns stay, which the new client ignores).
-- A function is any one outside pg_catalog and information_schema that no extension owns. A SQL-standard body
-- (BEGIN ATOMIC) records its column dependencies and is matched on them; every other body is text Postgres does not
-- parse for dependencies, so it is matched on its text: a body naming any of the five column names, in any letter
-- case (an unquoted identifier folds to lower case, so NEW.MINTED_BY reads minted_by), refuses. Text
-- cannot tell which relation a name belongs to (NEW.minted_by in a trigger function, a field of a nodes-typed
-- parameter, or action_tickets.minted_by all read the same), so the match over-refuses on purpose: a false refusal
-- only defers the drop to the next boot, and a missed reader would fail at run time after it. A function reading
-- only action_tickets.minted_by therefore refuses too; rewrite or drop it first (blind and LOCAL seats on #6277;
-- no function names any of the five today). A function that reads the whole row (to_jsonb(NEW), SELECT n.*)
-- names no column and is not a reader: it keeps working with four fewer keys.
--
-- Locks (blind seat on #6277): every table this file alters is locked up front, under the lock timeout, in the
-- order the statements below would take them and in the mode they need: nodes, edges and comment_meta ACCESS
-- EXCLUSIVE (column drop, ADD CONSTRAINT), then memories SHARE ROW EXCLUSIVE (its CREATE TRIGGER). A lock that is not granted in time
-- (lock_not_available, 55P03) or a deadlock (40P01) is turned into the HDPRF refusal, so a busy table defers the
-- migration to the next boot instead of stopping boot. Every later statement then runs on locks already held.
--
-- prisma/comment-invariants.sql is carried below in full and verbatim: this is its newest migration copy, and its
-- first statement rewrites chk_nodes_comment_unapproved without the mint clause (the rest is unchanged and
-- idempotent). Constraints first, then the columns, on the locks taken at the top (see Locks). The file ends with prisma/guard-search-path-invariants.sql verbatim, because
-- the comment invariants re-create four functions without their own SET search_path (#5096 rule). No explicit BEGIN/COMMIT: Prisma runs the file in one transaction,
-- so SET LOCAL holds for it and an HDPRF refusal leaves nothing applied (#3770). Idempotent: a second run changes
-- nothing.
--
-- ROLLBACK: after this migration no pre-#6254 image can serve (P2022 on every Node read). Recovery is the reverse
-- DDL, run as the owner under a grant, BEFORE rolling the image back; the columns come back empty, which those
-- images tolerate (they only read them, and every read answers "not minted"):
--   ALTER TABLE nodes ADD COLUMN minted_at TIMESTAMP(3), ADD COLUMN minted_by TEXT, ADD COLUMN minted_by_info TEXT,
--     ADD COLUMN minted_rev_no INTEGER, ADD COLUMN minted_hash TEXT;
-- The records themselves come back only from the dump taken before this deploy (recorded on #6254).

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  LOCK TABLE "nodes", "edges", "comment_meta" IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE "memories" IN SHARE ROW EXCLUSIVE MODE;
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'refusing to drop the node mint columns: a table it alters is busy (%)', SQLSTATE
      USING ERRCODE = 'HDPRF',
            HINT = 'The next boot retries (#6254); nothing was applied.';
END $$;

DO $$
DECLARE
  readers text;
BEGIN
  SELECT string_agg(DISTINCT what, ', ' ORDER BY what) INTO readers FROM (
    -- A view, materialized view or rule whose query reads a mint column.
    SELECT 'view or rule ' || r.ev_class::regclass::text AS what
    FROM pg_depend d
    JOIN pg_rewrite r ON r.oid = d.objid
    JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
    WHERE d.classid = 'pg_rewrite'::regclass AND d.refobjid = 'nodes'::regclass
      AND a.attname IN ('minted_at', 'minted_by', 'minted_by_info', 'minted_rev_no', 'minted_hash')
    UNION ALL
    -- A trigger whose WHEN clause, or whose UPDATE OF list, names a mint column.
    SELECT 'trigger ' || t.tgname
    FROM pg_trigger t
    JOIN pg_attribute a ON a.attrelid = t.tgrelid
    WHERE t.tgrelid = 'nodes'::regclass
      AND a.attname IN ('minted_at', 'minted_by', 'minted_by_info', 'minted_rev_no', 'minted_hash')
      AND (a.attnum = ANY (t.tgattr::int2[])
        OR EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_trigger'::regclass AND d.objid = t.oid
                     AND d.refobjid = t.tgrelid AND d.refobjsubid = a.attnum))
    UNION ALL
    -- A function whose body names a mint column (over-refuses on purpose, see the header), or whose SQL-standard
    -- body depends on one.
    SELECT 'function ' || p.oid::regprocedure::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = 'pg_proc'::regclass AND e.objid = p.oid AND e.deptype = 'e')
      AND (p.prosrc ~* '\mminted_(at|by|by_info|rev_no|hash)\M'
        OR EXISTS (SELECT 1 FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                   WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.refobjid = 'nodes'::regclass
                     AND a.attname IN ('minted_at', 'minted_by', 'minted_by_info', 'minted_rev_no', 'minted_hash')))
  ) found;
  IF readers IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to drop the node mint columns: still read by %', readers
      USING ERRCODE = 'HDPRF',
            HINT = 'Drop or rewrite the reader first (#6254); the columns stay until then.';
  END IF;
END $$;

-- #1591's mint constraint goes with the columns.
ALTER TABLE "nodes" DROP CONSTRAINT IF EXISTS "chk_node_mint_complete";

-- ===== prisma/comment-invariants.sql, verbatim (this is its newest migration copy) =====
-- #1606 / #1607 — comment-node invariants (`cor:dmo:110`). The ONE source of
-- this SQL: included verbatim by prisma/post-push.sql (dev DB, test template,
-- CI) and copied into the newest comment migration (prod, which does not run
-- post-push.sql): 20261005200000_comment_nodes, then #1721's
-- 20261010100000_comment_rulings, then the anchor CHECK in #1857
-- 20261013170000_encrypted_comment_anchor_nullable, then #1869's insert check in
-- 20261013180000_encrypted_anchor_hash_scrub, then #1935's commentable system
-- memories in 20261015100000_system_memories_commentable, then #2040's kind-aware
-- governed-edge triggers (INCLUDE) in 20261018230100_include_edges_lifecycle, then #6254's mint-free comment check in
-- 20261208200000_drop_node_mint_columns. Change it only together with a new
-- migration that carries the new text. Idempotent.
--
-- The application path refuses every case first with a typed error; these are
-- the backstop that makes a path bug fail loudly instead of corrupting.

-- A comment is never approved (cor:dmo:110:06).
ALTER TABLE "nodes" DROP CONSTRAINT IF EXISTS "chk_nodes_comment_unapproved";
ALTER TABLE "nodes" ADD CONSTRAINT "chk_nodes_comment_unapproved" CHECK (
  "node_type" <> 'comment'
  OR ("approved_rev_no" IS NULL AND "approval_hash" IS NULL));

-- An anchor carries its revision and an optional hash; other edges carry neither (cor:dmo:110:01).
ALTER TABLE "edges" DROP CONSTRAINT IF EXISTS "chk_edges_governed_anchor";
ALTER TABLE "edges" ADD CONSTRAINT "chk_edges_governed_anchor" CHECK (
  ("governed_kind" IS NOT DISTINCT FROM 'COMMENT_ANCHOR')
    = ("anchor_rev_no" IS NOT NULL)
  AND ("governed_kind" IS NOT DISTINCT FROM 'COMMENT_ANCHOR' OR "anchor_approval_hash" IS NULL)
  AND ("anchor_rev_no" IS NULL OR "anchor_rev_no" > 0)
  AND ("anchor_approval_hash" IS NULL OR "anchor_approval_hash" ~ '^[0-9a-f]{64}$'));

-- A thread state belongs to a top-level comment, and only to one.
ALTER TABLE "comment_meta" DROP CONSTRAINT IF EXISTS "chk_comment_meta_state_top_level";
ALTER TABLE "comment_meta" ADD CONSTRAINT "chk_comment_meta_state_top_level" CHECK (
  ("thread_root_id" IS NULL) = ("thread_state" IS NOT NULL)
  AND "author_key" ~ '^(w:[^:]+|ua:[^:]+:[^:]+|u:[^:]+|app:[^:]+)$'
  AND ("thread_deleted_at" IS NULL) = ("thread_deleted_cause" IS NULL)
  AND ("thread_deleted_cause" IS NULL OR "thread_deleted_cause" IN ('ADMIN', 'AUTHOR', 'MANAGER', 'TARGET')));

-- One open, live top-level thread per (target, author) (cor:dmo:110:05).
CREATE UNIQUE INDEX IF NOT EXISTS "comment_meta_one_open_thread"
  ON "comment_meta" ("target_node_id", "author_key")
  WHERE "thread_root_id" IS NULL AND "thread_state" = 'OPEN'
    AND "retracted_at" IS NULL AND "thread_deleted_at" IS NULL;

-- The whole-shape check of one comment node, run at COMMIT (deferred), so the
-- comment path may insert the node, its meta and its edge in any order.
CREATE OR REPLACE FUNCTION hadron_check_comment_node(p_node_id TEXT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  n RECORD; m RECORD; t RECORD; r RECORD; mem_class TEXT; edge_count INT; want_kind "EdgeGovernedKind"; want_target TEXT;
BEGIN
  SELECT id, node_type, memory_id, deleted_at INTO n FROM nodes WHERE id = p_node_id;
  SELECT * INTO m FROM comment_meta WHERE node_id = p_node_id;
  IF n.id IS NULL THEN
    RETURN; -- deleted (its meta cascades with it)
  END IF;
  IF n.node_type <> 'comment' THEN
    IF m.node_id IS NOT NULL THEN
      RAISE EXCEPTION 'COMMENT_INVARIANT: node % has comment_meta but is not a comment', p_node_id USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;
  IF m.node_id IS NULL THEN
    RAISE EXCEPTION 'COMMENT_INVARIANT: comment node % has no comment_meta (only the comment path creates a comment)', p_node_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT id, node_type, memory_id INTO t FROM nodes WHERE id = m.target_node_id;
  IF t.node_type = 'comment' THEN
    RAISE EXCEPTION 'COMMENT_INVARIANT: comment % targets another comment', p_node_id USING ERRCODE = 'check_violation';
  END IF;
  IF t.memory_id IS DISTINCT FROM n.memory_id THEN
    RAISE EXCEPTION 'COMMENT_INVARIANT: comment % is not in its target''s memory', p_node_id USING ERRCODE = 'check_violation';
  END IF;
  -- Only a LIVE comment needs a commentable memory: a deleted thread is gone
  -- from every check (cor:dmo:110:05) but keeps its history, so it may follow
  -- its target into a private memory (cor:dmo:110:02; system memories are
  -- commentable since #1935).
  SELECT class INTO mem_class FROM memories WHERE id = n.memory_id;
  IF n.deleted_at IS NULL AND (mem_class IS NULL OR mem_class NOT IN ('app', 'knowledge', 'personal', 'group', 'system')) THEN
    RAISE EXCEPTION 'COMMENT_INVARIANT: comment % is in a % memory, which is not commentable', p_node_id, mem_class USING ERRCODE = 'check_violation';
  END IF;
  IF m.thread_root_id IS NOT NULL THEN
    SELECT cm.thread_root_id, cm.target_node_id, rn.memory_id INTO r
      FROM comment_meta cm JOIN nodes rn ON rn.id = cm.node_id WHERE cm.node_id = m.thread_root_id;
    IF r.target_node_id IS NULL OR r.thread_root_id IS NOT NULL
       OR r.target_node_id <> m.target_node_id OR r.memory_id <> n.memory_id THEN
      RAISE EXCEPTION 'COMMENT_INVARIANT: reply % does not belong to a top-level comment on its target', p_node_id USING ERRCODE = 'check_violation';
    END IF;
    want_kind := 'COMMENT_REPLY'; want_target := m.thread_root_id;
  ELSE
    want_kind := 'COMMENT_ANCHOR'; want_target := m.target_node_id;
  END IF;
  SELECT count(*) INTO edge_count FROM edges WHERE source_id = p_node_id AND governed_kind IN ('COMMENT_ANCHOR', 'COMMENT_REPLY');
  IF edge_count <> 1 OR NOT EXISTS (
    SELECT 1 FROM edges WHERE source_id = p_node_id AND governed_kind = want_kind AND target_id = want_target
  ) THEN
    RAISE EXCEPTION 'COMMENT_INVARIANT: comment % must have exactly one % edge to %', p_node_id, want_kind, want_target USING ERRCODE = 'check_violation';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION hadron_comment_node_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE c RECORD; target_encrypted BOOLEAN;
BEGIN
  IF TG_TABLE_NAME = 'nodes' THEN
    PERFORM hadron_check_comment_node(NEW.id);
    -- A commented target that changes memory must take its threads along.
    IF TG_OP = 'UPDATE' AND OLD.memory_id IS DISTINCT FROM NEW.memory_id THEN
      FOR c IN SELECT node_id FROM comment_meta WHERE target_node_id = NEW.id LOOP
        PERFORM hadron_check_comment_node(c.node_id);
      END LOOP;
    END IF;
  ELSIF TG_TABLE_NAME = 'comment_meta' THEN
    PERFORM hadron_check_comment_node(CASE WHEN TG_OP = 'DELETE' THEN OLD.node_id ELSE NEW.node_id END);
  ELSIF TG_TABLE_NAME = 'edges' THEN
    -- An anchor is born with a hash exactly when its target is plaintext
    -- (cor:dmo:110:01; #1869, Rook's #1866 P3-3). Checked at insert only: a
    -- thread that later moves, or whose memory is later encrypted, keeps its row.
    IF NEW.governed_kind = 'COMMENT_ANCHOR' THEN
      SELECT m.is_encrypted INTO target_encrypted
        FROM nodes t JOIN memories m ON m.id = t.memory_id WHERE t.id = NEW.target_id;
      IF target_encrypted AND NEW.anchor_approval_hash IS NOT NULL THEN
        RAISE EXCEPTION 'COMMENT_INVARIANT: anchor % of comment % carries a hash, but its target is in an encrypted memory', NEW.id, NEW.source_id USING ERRCODE = 'check_violation';
      ELSIF NOT target_encrypted AND NEW.anchor_approval_hash IS NULL THEN
        RAISE EXCEPTION 'COMMENT_INVARIANT: anchor % of comment % has no hash, but its target is in a plaintext memory', NEW.id, NEW.source_id USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    PERFORM hadron_check_comment_node(NEW.source_id);
  ELSIF TG_TABLE_NAME = 'memories' THEN
    FOR c IN SELECT cm.node_id FROM comment_meta cm JOIN nodes n ON n.id = cm.node_id WHERE n.memory_id = NEW.id LOOP
      PERFORM hadron_check_comment_node(c.node_id);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS nodes_comment_insert ON "nodes";
CREATE CONSTRAINT TRIGGER nodes_comment_insert AFTER INSERT ON "nodes"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.node_type = 'comment')
  EXECUTE FUNCTION hadron_comment_node_changed();
DROP TRIGGER IF EXISTS nodes_comment_update ON "nodes";
CREATE CONSTRAINT TRIGGER nodes_comment_update AFTER UPDATE OF node_type, memory_id, deleted_at ON "nodes"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.node_type = 'comment' OR OLD.node_type = 'comment' OR OLD.memory_id IS DISTINCT FROM NEW.memory_id)
  EXECUTE FUNCTION hadron_comment_node_changed();
DROP TRIGGER IF EXISTS comment_meta_changed ON "comment_meta";
CREATE CONSTRAINT TRIGGER comment_meta_changed AFTER INSERT OR UPDATE OR DELETE ON "comment_meta"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION hadron_comment_node_changed();
DROP TRIGGER IF EXISTS edges_governed_insert ON "edges";
CREATE CONSTRAINT TRIGGER edges_governed_insert AFTER INSERT ON "edges"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.governed_kind IN ('COMMENT_ANCHOR', 'COMMENT_REPLY'))
  EXECUTE FUNCTION hadron_comment_node_changed();
DROP TRIGGER IF EXISTS memories_comment_class ON "memories";
CREATE CONSTRAINT TRIGGER memories_comment_class AFTER UPDATE OF class ON "memories"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.class IS DISTINCT FROM NEW.class)
  EXECUTE FUNCTION hadron_comment_node_changed();

-- Governed edges are immutable (cor:dmo:110:01/04). The memory column may
-- follow a cross-memory move of the thread; nothing else changes. A delete is
-- allowed only as part of deleting the comment node (or its whole memory).
CREATE OR REPLACE FUNCTION hadron_edges_governed_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- A kind never changes once set (INCLUDE rows included), and a comment edge
    -- keeps its identity. INCLUDE rows (#2040) are replaced by delete + insert
    -- by the derived-edge sync, never rewritten in place.
    IF OLD.governed_kind = 'INCLUDE' AND NEW.governed_kind IS NOT DISTINCT FROM 'INCLUDE' THEN
      IF OLD.source_id <> NEW.source_id OR OLD.target_id <> NEW.target_id OR OLD.loc <> NEW.loc
         OR OLD.name IS DISTINCT FROM NEW.name OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at THEN
        RAISE EXCEPTION 'COMMENT_INVARIANT: derived include edge % is immutable (replace it by delete and insert)', OLD.id USING ERRCODE = 'check_violation';
      END IF;
    ELSIF OLD.governed_kind IS DISTINCT FROM NEW.governed_kind
       OR (OLD.governed_kind IN ('COMMENT_ANCHOR', 'COMMENT_REPLY') AND (
         OLD.source_id <> NEW.source_id OR OLD.target_id <> NEW.target_id OR OLD.loc <> NEW.loc
         OR OLD.anchor_rev_no IS DISTINCT FROM NEW.anchor_rev_no
         OR OLD.anchor_approval_hash IS DISTINCT FROM NEW.anchor_approval_hash
         OR OLD.name IS DISTINCT FROM NEW.name
         OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)) THEN
      RAISE EXCEPTION 'COMMENT_INVARIANT: governed comment edge % is immutable', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.governed_kind IN ('COMMENT_ANCHOR', 'COMMENT_REPLY')
     AND EXISTS (SELECT 1 FROM nodes WHERE id = OLD.source_id)
     AND EXISTS (SELECT 1 FROM memories WHERE id = OLD.memory_id) THEN
    RAISE EXCEPTION 'COMMENT_INVARIANT: governed comment edge % is removed only with its comment', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS edges_governed_immutable ON "edges";
CREATE TRIGGER edges_governed_immutable BEFORE UPDATE OR DELETE ON "edges"
  FOR EACH ROW EXECUTE FUNCTION hadron_edges_governed_immutable();

-- A comment's target, thread and author never change (cor:dmo:110:01/05).
CREATE OR REPLACE FUNCTION hadron_comment_meta_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.node_id <> NEW.node_id OR OLD.target_node_id <> NEW.target_node_id
     OR OLD.thread_root_id IS DISTINCT FROM NEW.thread_root_id OR OLD.author_key <> NEW.author_key THEN
    RAISE EXCEPTION 'COMMENT_INVARIANT: a comment''s target, thread and author are immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS comment_meta_immutable ON "comment_meta";
CREATE TRIGGER comment_meta_immutable BEFORE UPDATE ON "comment_meta"
  FOR EACH ROW EXECUTE FUNCTION hadron_comment_meta_immutable();
-- ===== end of prisma/comment-invariants.sql =====


ALTER TABLE "nodes"
  DROP COLUMN IF EXISTS "minted_at",
  DROP COLUMN IF EXISTS "minted_by",
  DROP COLUMN IF EXISTS "minted_by_info",
  DROP COLUMN IF EXISTS "minted_rev_no",
  DROP COLUMN IF EXISTS "minted_hash";

-- #5096 (same class as #5089): pin the schema search path of every guard function, so a session-local (pg_temp) table or function
-- of the same name cannot stand in for the real one a guard reads. One source: the newest migration to carry it (today
-- 20261129120100_guard_function_search_path_repin) ends with it verbatim (pinned by src/lib/guardSearchPath5096.test.ts), and post-push.sql
-- applies it LAST, after every file that (re)creates a function: CREATE OR REPLACE FUNCTION without a SET clause resets a function's
-- configuration, so this must run after them.
--
-- Read qualification only: no gate logic, trigger condition or CHECK semantics change. `public, pg_temp` lists pg_temp LAST, so the
-- temp schema is searched after public and never before it (pg_catalog is always first).
--
-- The premise, enforced and not assumed: every guard resolves its names inside `public`. Pinning the path is behaviour-neutral only if
-- no relation the application owns lives in another schema, so the loop REFUSES (SQLSTATE HDPRF: boot serves the schema it has and logs
-- the refusal, nothing is pinned) when a table, view, sequence or foreign table of another non-system, non-extension schema exists. On
-- the development and test databases and on a migrate-built database every function body was swept and none names another schema.
--
-- Scope: every function in schema public that is not extension-owned and has no search_path setting yet (another SET, such as work_mem,
-- does not exempt it). IMMUTABLE functions are included: Postgres does not enforce "immutable means reads no table", and pinning one
-- changes nothing a caller can see. Procedures and aggregates are out of the loop; src/lib/guardSearchPath5096.test.ts proves none
-- exist in public. A function the migrating role cannot alter (not its own, or a member's) is skipped with a NOTICE and then named by
-- that test, instead of aborting the deploy. A new function must carry `SET search_path = public, pg_temp` in its own CREATE or be
-- covered by a later migration that re-runs this loop; the test is red on any that is neither.
DO $guard_search_path$
DECLARE
  f record;
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
       AND n.nspname NOT IN ('public', 'pg_catalog', 'information_schema')
       AND n.nspname NOT LIKE 'pg\_toast%'
       AND n.nspname NOT LIKE 'pg\_temp%'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  ) THEN
    RAISE EXCEPTION 'guard search_path: an application relation lives outside schema public, so pinning the path could change what a guard reads; nothing was pinned'
      USING ERRCODE = 'HDPRF';
  END IF;
  FOR f IN
    SELECT p.oid AS fn_oid, pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE') AS alterable
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prokind = 'f'
       AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}'::text[])) AS c WHERE c LIKE 'search_path=%')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    IF f.alterable THEN
      EXECUTE pg_catalog.format('ALTER FUNCTION %s SET search_path = public, pg_temp', f.fn_oid::regprocedure);
    ELSE
      RAISE NOTICE 'guard search_path: % is not owned by the migrating role and was not pinned', f.fn_oid::regprocedure;
    END IF;
  END LOOP;
END
$guard_search_path$;
