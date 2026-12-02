-- #5485 (Holger, 2026-11-28): the task role family, stage 1 of the retype of tasks and processes to node type
-- `system`, and the database rule for the task roles.
--
-- One migration. It refuses on data in one case only (step 0 of the source: a governed task role on a row that is not
-- runnable), with SQLSTATE HDPRF, so boot logs it and serves the schema it has (#3770). It is a verbatim copy of
-- its ONE source, prisma/task-role-family.sql (pinned by src/lib/taskRoleFamilyMigration5485.test.ts). Prisma sends
-- this file as one batch, so the lock taken first is held until the CHECK is in place, and a failure rolls all back.
--
-- Deploy: after #5453 (the definition-node roles, on main). An image from before this change still finds a retyped task
-- by its runnable flag, but its search leaves `system` nodes out unless asked (`allNodeTypes` or nodeType `system`).

-- #5485 (Holger, 2026-11-28) — the task role family, stage 1 of the retype of tasks and processes to node type
-- `system` (the instruction class), and the database rule for the task roles. The ONE source of this SQL: included
-- verbatim by prisma/post-push.sql (dev DB, test template, CI), after boot-prompt-invariants.sql, and copied into
-- 20261202120000_task_role_family (prod, which does not run post-push.sql). Change it only together with a new
-- migration that carries the new text. Idempotent: a second run finds no row to change.
--
-- It refuses in ONE case only (#5489 review; Eden's ruling A, team chat 168458): step 0 below. Every other row class
-- the CHECK at its end would refuse is moved first (step 1), and comment rows are exempt from the CHECK.
--
--   0. a task-family role on a row that is NOT runnable, where an enabled role rule of that memory governs the role
--      (the role's own key or a dotted ancestor key): step 1 would clear that role and silently drop the node out of
--      its writer governance, so the migration REFUSES (SQLSTATE HDPRF: boot logs it, serves the schema it has, and
--      retries on the next boot) until an operator resolves those rows (make each runnable, or give it another role,
--      through a governed write). The census query is in the PR (#5489) and repeats this step's SELECT.
--   1. a task-family role (`task`, `task.*`) on a row that is NOT runnable   -> role NULL (the CHECK allows no such row)
--   2. a runnable row with role `role-task`                                   -> `task.role`
--  2b. the rulebooks follow step 2 (#5489 review, Rook): beside every `role-task` rule a `task.role` rule with the same
--      fields (the `role-task` row stays, for `role-task.*` nodes step 2 does not rename); and under an enabled strict
--      `task` rule with no `task.role` row, a DISABLED `task.role` row, which declares the sub-role (so it is not refused)
--      and governs nothing itself (so the `task` rule governs it). Configs (`node_role_rules`) and templates alike. A
--      `task.role` row that already exists is left as it is.
--   3. a runnable row with no role                                            -> `task`
--      (steps 2 and 3 run in EVERY memory and change the ROLE only, never the node type)
--   4. a runnable node that carries another role keeps it; only its count is logged. These are what a later removal
--      of `isRunnable` has to resolve.
--   5. in an Agent's system memory or an install memory only, rows typed `task` or `info` become `system` when they
--      are runnable, carry a process-family role (`process`, `process.*`), or are the `tasks` or `processes` parent.
--      A `comment`, `chat-message`, `record` or any other typed row is never retyped, and no statement that names
--      `node_type` can select a comment (the comment trigger fires on `UPDATE OF node_type`).
--   6. the CHECK `chk_nodes_task_role_runnable`: a task-family role only on a runnable row, comment rows exempt (step 1
--      does not write them, so the CHECK must not judge them). The reverse (a runnable row has a task role) is NOT
--      enforced: `isRunnable` stays the thing that makes a node a task.
--
-- What it does not touch:
--   * `node_revisions` is history and stays as captured. A restore maps an old capture forward in code
--     (`modernTaskKind`, src/lib/instructionRoles.ts), so no restore brings the `task` type or `role-task` back.
--   * Approval, signatures, edges, content. Approval and signature hashes cover the title, abstract and content,
--     never the type or the role, so an approved task reads approved afterwards.
--   * `revision_content_hash` covers `node_type` and `role`. A row whose stored hash matched its state is given the
--     refresh marker, so the read-time reconcile does not see this as a change made outside a revisioned writer
--     (which would cut a new revision past the approved one). A row that had already drifted is left drifted.
--
-- Soft-deleted rows are included, so an undelete brings back today's kind. Encrypted memories are included: type,
-- role and loc are plaintext columns, and no content is read or written here.
--
-- One DO block, so it is atomic wherever it runs. It takes ACCESS EXCLUSIVE on `nodes` FIRST: the CHECK needs that
-- lock anyway, and taking it after the row locks of the updates would be a lock upgrade that can deadlock.
DO $task_role_family$
DECLARE
  cleared bigint;
  renamed bigint;
  given bigint;
  retyped bigint;
  kept bigint;
  governed bigint;
  declared bigint;
  moved bigint;
BEGIN
  LOCK TABLE "nodes" IN ACCESS EXCLUSIVE MODE;

  -- 0. A governed task role on a row that is not runnable is never cleared silently: refuse instead (ruling A).
  SELECT count(*) INTO governed FROM "nodes" n
    JOIN "memory_configs" c ON c."memory_id" = n."memory_id"
   WHERE n."is_runnable" IS NOT TRUE AND n."node_type" <> 'comment' AND (n."role" = 'task' OR n."role" LIKE 'task.%')
     AND EXISTS (SELECT 1 FROM "node_role_rules" r
                  WHERE r."config_id" = c."id" AND r."enabled"
                    AND (r."role" = n."role" OR left(n."role", length(r."role") + 1) = r."role" || '.'));
  IF governed > 0 THEN
    RAISE EXCEPTION '#5485 task role family: % node(s) carry a governed task-family role but are not runnable; make each runnable or give it another role, then redeploy', governed
      USING ERRCODE = 'HDPRF';
  END IF;

  -- 1. The CHECK below allows no task role on a row that is not runnable.
  UPDATE "nodes" n SET
    "role" = NULL,
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE n."is_runnable" IS NOT TRUE AND n."node_type" <> 'comment' AND (n."role" = 'task' OR n."role" LIKE 'task.%');
  GET DIAGNOSTICS cleared = ROW_COUNT;

  -- 2. A role task: the role the clients wrote becomes the family member.
  UPDATE "nodes" n SET
    "role" = 'task.role',
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE n."is_runnable" IS TRUE AND n."node_type" <> 'comment' AND n."role" = 'role-task';
  GET DIAGNOSTICS renamed = ROW_COUNT;

  -- 2b. The rulebooks follow step 2 (see the header). Inserts only; no existing rule changes.
  INSERT INTO "node_role_rules" ("id", "config_id", "role", "author_task_id", "author_task_required", "validation_task_id",
      "validation_task_required", "description_node_id", "strict_sub_roles", "writers", "validate_by", "enabled", "source_template_id",
      "locked", "revision", "created_at", "created_by")
  SELECT replace(gen_random_uuid()::text, '-', ''), r."config_id", 'task.role', r."author_task_id", r."author_task_required", r."validation_task_id",
      r."validation_task_required", r."description_node_id", r."strict_sub_roles", r."writers", r."validate_by", r."enabled", r."source_template_id",
      r."locked", 1, now(), 'migration:5485'
    FROM "node_role_rules" r
   WHERE r."role" = 'role-task'
     AND NOT EXISTS (SELECT 1 FROM "node_role_rules" t WHERE t."config_id" = r."config_id" AND t."role" = 'task.role');
  GET DIAGNOSTICS declared = ROW_COUNT;
  INSERT INTO "node_role_rules" ("id", "config_id", "role", "enabled", "revision", "created_at", "created_by")
  SELECT replace(gen_random_uuid()::text, '-', ''), r."config_id", 'task.role', false, 1, now(), 'migration:5485'
    FROM "node_role_rules" r
   WHERE r."role" = 'task' AND r."enabled" AND r."strict_sub_roles"
     AND NOT EXISTS (SELECT 1 FROM "node_role_rules" t WHERE t."config_id" = r."config_id" AND t."role" = 'task.role');
  GET DIAGNOSTICS moved = ROW_COUNT; declared := declared + moved;
  INSERT INTO "memory_config_template_rules" ("id", "template_id", "role", "author_task_id", "author_task_required", "validation_task_id",
      "validation_task_required", "description_node_id", "strict_sub_roles", "writers", "validate_by", "enabled")
  SELECT replace(gen_random_uuid()::text, '-', ''), r."template_id", 'task.role', r."author_task_id", r."author_task_required", r."validation_task_id",
      r."validation_task_required", r."description_node_id", r."strict_sub_roles", r."writers", r."validate_by", r."enabled"
    FROM "memory_config_template_rules" r
   WHERE r."role" = 'role-task'
     AND NOT EXISTS (SELECT 1 FROM "memory_config_template_rules" t WHERE t."template_id" = r."template_id" AND t."role" = 'task.role');
  GET DIAGNOSTICS moved = ROW_COUNT; declared := declared + moved;
  INSERT INTO "memory_config_template_rules" ("id", "template_id", "role", "enabled")
  SELECT replace(gen_random_uuid()::text, '-', ''), r."template_id", 'task.role', false
    FROM "memory_config_template_rules" r
   WHERE r."role" = 'task' AND r."enabled" AND r."strict_sub_roles"
     AND NOT EXISTS (SELECT 1 FROM "memory_config_template_rules" t WHERE t."template_id" = r."template_id" AND t."role" = 'task.role');
  GET DIAGNOSTICS moved = ROW_COUNT; declared := declared + moved;

  -- 3. Every other runnable node with no role is a task.
  UPDATE "nodes" n SET
    "role" = 'task',
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE n."is_runnable" IS TRUE AND n."node_type" <> 'comment' AND n."role" IS NULL;
  GET DIAGNOSTICS given = ROW_COUNT;

  -- 4. Counted, not changed.
  SELECT count(*) INTO kept FROM "nodes" n
   WHERE n."is_runnable" IS TRUE AND n."role" IS NOT NULL AND n."role" <> 'task' AND n."role" NOT LIKE 'task.%';

  -- 5. Stage 1 of the retype: Agent system memories and install memories (the placement of boot-prompt-approval-invariants.sql).
  UPDATE "nodes" n SET
    "node_type" = 'system',
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  FROM "memories" m
  WHERE m."id" = n."memory_id" AND m."class" = 'system'
    AND (m."is_install_memory" OR EXISTS (SELECT 1 FROM "agents" a WHERE a."system_memory_id" = m."id"))
    AND n."node_type" IN ('task', 'info')
    AND (n."is_runnable" IS TRUE OR n."role" = 'process' OR n."role" LIKE 'process.%' OR n."loc" IN ('tasks', 'processes'));
  GET DIAGNOSTICS retyped = ROW_COUNT;

  RAISE NOTICE '#5485 task role family: % task role(s) set, % role-task renamed, % task.role rule(s) added, % task role(s) cleared on a node that is not runnable, % retyped; % runnable node(s) with another role kept',
    given, renamed, declared, cleared, retyped, kept;
END
$task_role_family$;

-- 6. The database rule, one way: a task-family role implies a runnable row.
ALTER TABLE "nodes" DROP CONSTRAINT IF EXISTS "chk_nodes_task_role_runnable";
-- #5489 review (Bindi F1, Ella F2, Bob): a comment row is exempt, exactly the class step 1 leaves alone, so no comment
-- can make this ADD CONSTRAINT fail, and step 1 never has to write a comment row (a comment is never a task).
ALTER TABLE "nodes" ADD CONSTRAINT "chk_nodes_task_role_runnable" CHECK (
  "node_type" = 'comment' OR NOT COALESCE("role" = 'task' OR "role" LIKE 'task.%', false) OR "is_runnable" IS TRUE);
