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
-- HDPRF refusal (gate, GAPS delta 4): refuses only while a view or rule, a trigger, or a function in public still
-- reads a mint column (looked up in the catalog). It refuses nothing on data: Holger accepted the data loss. Boot
-- then marks this migration rolled back and serves the schema that exists (the columns stay, which the new client
-- ignores). A function is matched on its body text: minted_at, minted_by_info, minted_rev_no and minted_hash name
-- only node columns; minted_by alone is not matched, because action_tickets.minted_by shares the name.
--
-- The comment invariant below is prisma/comment-invariants.sql's first statement, verbatim (that file names this
-- migration as its newest copy). Constraints first, then the columns (ACCESS EXCLUSIVE on nodes), with a lock
-- timeout so the drop fails fast instead of queueing every request. Idempotent: a second run changes nothing.
--
-- ROLLBACK: after this migration no pre-#6254 image can serve (P2022 on every Node read). Recovery is the reverse
-- DDL, run as the owner under a grant, BEFORE rolling the image back; the columns come back empty, which those
-- images tolerate (they only read them, and every read answers "not minted"):
--   ALTER TABLE nodes ADD COLUMN minted_at TIMESTAMP(3), ADD COLUMN minted_by TEXT, ADD COLUMN minted_by_info TEXT,
--     ADD COLUMN minted_rev_no INTEGER, ADD COLUMN minted_hash TEXT;
-- The records themselves come back only from the dump taken before this deploy (recorded on #6254).

BEGIN;

SET LOCAL lock_timeout = '10s';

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
    -- A function in public whose body names a node-only mint column.
    SELECT 'function public.' || p.proname
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosrc ~ '\mminted_(at|by_info|rev_no|hash)\M'
  ) found;
  IF readers IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to drop the node mint columns: still read by %', readers
      USING ERRCODE = 'HDPRF',
            HINT = 'Drop or rewrite the reader first (#6254); the columns stay until then.';
  END IF;
END $$;

-- #1591's mint constraint goes with the columns.
ALTER TABLE "nodes" DROP CONSTRAINT IF EXISTS "chk_node_mint_complete";

-- A comment is never approved (cor:dmo:110:06).
ALTER TABLE "nodes" DROP CONSTRAINT IF EXISTS "chk_nodes_comment_unapproved";
ALTER TABLE "nodes" ADD CONSTRAINT "chk_nodes_comment_unapproved" CHECK (
  "node_type" <> 'comment'
  OR ("approved_rev_no" IS NULL AND "approval_hash" IS NULL));

ALTER TABLE "nodes"
  DROP COLUMN IF EXISTS "minted_at",
  DROP COLUMN IF EXISTS "minted_by",
  DROP COLUMN IF EXISTS "minted_by_info",
  DROP COLUMN IF EXISTS "minted_rev_no",
  DROP COLUMN IF EXISTS "minted_hash";

COMMIT;
