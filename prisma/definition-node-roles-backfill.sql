-- #5453 (Holger, 2026-11-27) — every node that defines an Agent is type `system`, and a role names its kind.
-- The data step. The ONE source of this SQL: included verbatim by prisma/post-push.sql (dev DB, test template,
-- CI), just before boot-prompt-invariants.sql, and copied into 20261129120000_definition_node_roles (prod, which
-- does not run post-push.sql), where the constraint swap follows it in the same transaction. Change it only
-- together with a new migration that carries the new text.
--
-- It NEVER refuses: there is no RAISE EXCEPTION in it, and every row class that would make the CHECK that follows
-- fail is moved first (steps 0 and 1). Idempotent: a second run finds no row to change.
--
--   0. role `prompt.boot.compiled` on a node that is NOT a compiled prompt  -> role `prompt.boot.source`
--   1. node type `compiled-boot-prompt`                                      -> `system` / `prompt.boot.compiled`
--   2. role `boot-prompt`, `boot-prompt.source` or `boot-prompt.compiled`    -> `prompt.boot.source`; `info` -> `system`
--      any other role `boot-prompt.<x>` (not a rule)                         -> `prompt.boot.<x>`;    `info` -> `system`
--   3. role `boot-prompt-rule` or `boot-prompt.rule`                         -> `prompt.boot.rule`;   `info` -> `system`
--      role `boot-prompt-rule.<x>` or `boot-prompt.rule.<x>`                 -> `prompt.boot.rule.<x>`; `info` -> `system`
--   3b. node type `prompt`, in EVERY memory                                  -> `system`; role NULL -> `prompt`
--      (Holger retired the node type `prompt` into `system`, decision record sections 16 and 17: an exception to the
--      rule below that only `info` is retyped)
--   4. in an Agent's system memory or an install memory, by loc, `info` and `system` rows only:
--        conversations:<c>                      role NULL -> `chatbot.conversation`, type `system`
--        conversations:<c>:<s>                  role NULL -> `chatbot.stage`,        type `system`
--        prompts:<c>:<s> and below              role NULL -> `chatbot.prompt`,       type `system`
--        boot, boot:rules, conversations, prompts, prompts:<c>   `info` -> `system`, no role set
--   5. the role rulebooks follow the nodes (`node_role_rules`, per config; `memory_config_template_rules`, per template):
--        rule key `boot-prompt`           -> `prompt.boot`         `boot-prompt.<x>`      -> `prompt.boot.<x>`
--        rule key `boot-prompt-rule`      -> `prompt.boot.rule`    `boot-prompt-rule.<x>` -> `prompt.boot.rule.<x>`
--        rule key `boot-prompt.compiled`  -> `prompt.boot.source`, as step 2 does with the nodes (the exception to `<x>`)
--      Without it a writer restriction keyed on the old names would govern nothing after steps 2 and 3 (Rook, #5461
--      sec10 P2-1). Every field of the row moves with its key. Where the new key already has a row in that rulebook
--      (another old key mapped there first in this run, or someone wrote it), nothing is merged but what can only refuse
--      more: when the old row is enabled, the existing row takes the STRICTER of the two levels (ADMIN over OWNER over
--      ALL), strict sub-roles and a required author task if either row has them (Arianna, #5461), and is enabled, so a disabled row at the new key cannot switch off a restriction the old key enforced
--      (Riana, #5464 sec10 delta P2-1); it keeps every other field. A disabled old row changes nothing. The old row is left
--      as it is (it then governs nothing, and nothing is deleted). So no writer gains access, and no rule is lost
--      without a trace. Enabling the existing row also brings its other fields into force (an author task, strict
--      sub-roles): that can only refuse more. A new key is never longer than the old one, so the
--      grammar and length CHECKs cannot refuse it. Idempotent: a second run finds the old keys already gone, or raises
--      a level that is already the stricter one.
--
-- What it does not touch, and why:
--   * A role is only ever SET where it is NULL or a legacy family role (`boot-prompt[.<x>]`, `boot-prompt-rule[.<x>]`). Two exceptions,
--     both forced by the compiled mark moving to the role: step 0 (before this change any writer could put
--     `prompt.boot.compiled` on an ordinary node, where it meant nothing; left alone, that node would become a
--     compiled prompt no compile wrote), and step 1 (a compiled node keeps being one whatever family role it had).
--   * A node type other than `info` on a source, a rule or a script node is somebody's choice and is kept; only
--     the default `info` becomes `system` (step 3b's retired type `prompt` excepted). `comment`, `chat-message` and `record` rows are never retyped, and no
--     statement that names `node_type` can select a comment (the comment trigger fires on `UPDATE OF node_type`).
--   * `node_revisions` is history and stays as captured. A restore maps an old capture forward in code
--     (`modernBootPromptKind`, src/lib/bootPrompt.ts), so no restore brings the retired type or the bare role back.
--   * Approval, signatures, the `compiled-from` edge and the three pointers. Approval and signature hashes cover
--     the title, abstract and content, never the type or the role. Step 3 moves a rule INTO the boot-prompt
--     family, which the approval-entry triggers (boot-prompt-approval-invariants.sql) answer by clearing the
--     approval hash of the node and of its revisions. Step 3 remembers those hashes and puts them back, so a rule
--     keeps the approval it had (a source that includes it with `approved` keeps compiling). From then on only
--     whoever manages its Agent or App approves a rule. No trigger is disabled and no DDL runs in this block.
--   * `revision_content_hash` covers `node_type` and `role`. A row whose stored hash matched its state is given
--     the refresh marker, so the read-time reconcile does not see this as a change made outside a revisioned
--     writer (which would cut a new revision past the approved one). A row that had already drifted is left
--     drifted (the #3523 rule).
--
-- Soft-deleted rows are included, so an undelete brings back today's kind. Encrypted memories are included:
-- `node_type`, `role` and `loc` are plaintext columns, and no content is read or written here.
--
-- One DO block, so it is atomic wherever it runs (psql runs post-push.sql statement by statement). It takes
-- ACCESS EXCLUSIVE on `nodes` FIRST: the constraint swap needs that lock anyway, and taking it after the row
-- locks of the updates would be a lock upgrade that can deadlock against a concurrent writer.
DO $definition_node_roles$
DECLARE
  moved bigint;
  total bigint := 0;
  rule_approvals jsonb;
  rule_revision_approvals jsonb;
  rule_row record;
  new_key text;
  renamed_ids text[];
BEGIN
  LOCK TABLE "nodes" IN ACCESS EXCLUSIVE MODE;

  -- 0. A compiled ROLE on a node that no compile wrote. Role only: `node_type` is not named, so the comment
  --    trigger cannot fire, whatever the row is.
  --    Before this change `prompt.boot.compiled` was an ordinary role, so any writer could approve such a node. Becoming
  --    a source in a placed memory is an ENTRY into the manager-approved family, and no trigger sees it as one: the
  --    triggers in place on a production database still key on `boot-prompt` (they are re-keyed after this block), and
  --    the re-keyed ones already count `prompt.boot.compiled` as inside the family. So step 0 ends those approvals
  --    itself, on the node and on its revisions, exactly as the entry triggers would (#5461 sec10 P3-1). "Placed" is
  --    written out here, not called: on a fresh database this block runs before the function is created.
  UPDATE "node_revisions" r SET "approval_hash" = NULL
    FROM "nodes" n
   WHERE r."node_id" = n."id" AND r."approval_hash" IS NOT NULL
     AND n."role" = 'prompt.boot.compiled' AND n."node_type" NOT IN ('compiled-boot-prompt', 'system')
     AND (EXISTS (SELECT 1 FROM "agents" a WHERE a."system_memory_id" = n."memory_id")
          OR EXISTS (SELECT 1 FROM "memories" m WHERE m."id" = n."memory_id" AND m."class" = 'system' AND m."is_install_memory"));
  UPDATE "nodes" n SET
    "role" = 'prompt.boot.source',
    "approval_hash" = CASE WHEN EXISTS (SELECT 1 FROM "agents" a WHERE a."system_memory_id" = n."memory_id")
                             OR EXISTS (SELECT 1 FROM "memories" m WHERE m."id" = n."memory_id" AND m."class" = 'system' AND m."is_install_memory")
                           THEN NULL ELSE n."approval_hash" END,
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE n."role" = 'prompt.boot.compiled' AND n."node_type" NOT IN ('compiled-boot-prompt', 'system');
  GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;
  -- The same role on a `system` node. On a database that has NOT been migrated yet the compile still writes the
  -- retired type, so a `system` row that carries the compiled role was written by a generic door: a source too.
  -- "Not migrated yet" is read off the old CHECK, which the constraint swap that follows this block removes; once it
  -- is gone, `system` / `prompt.boot.compiled` is exactly what a compile writes and this statement must not run
  -- again (post-push.sql runs this block on every dev setup).
  IF EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = '"nodes"'::regclass AND c.conname = 'chk_nodes_compiled_boot_prompt_role') THEN
    UPDATE "node_revisions" r SET "approval_hash" = NULL
      FROM "nodes" n
     WHERE r."node_id" = n."id" AND r."approval_hash" IS NOT NULL
       AND n."role" = 'prompt.boot.compiled' AND n."node_type" = 'system'
       AND (EXISTS (SELECT 1 FROM "agents" a WHERE a."system_memory_id" = n."memory_id")
            OR EXISTS (SELECT 1 FROM "memories" m WHERE m."id" = n."memory_id" AND m."class" = 'system' AND m."is_install_memory"));
    UPDATE "nodes" n SET
      "role" = 'prompt.boot.source',
      "approval_hash" = CASE WHEN EXISTS (SELECT 1 FROM "agents" a WHERE a."system_memory_id" = n."memory_id")
                               OR EXISTS (SELECT 1 FROM "memories" m WHERE m."id" = n."memory_id" AND m."class" = 'system' AND m."is_install_memory")
                             THEN NULL ELSE n."approval_hash" END,
      "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
    WHERE n."role" = 'prompt.boot.compiled' AND n."node_type" = 'system';
    GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;
  END IF;

  -- 1. The compiled prompt: the retired type becomes `system`, and the role carries the mark.
  UPDATE "nodes" n SET
    "node_type" = 'system',
    "role" = 'prompt.boot.compiled',
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE n."node_type" = 'compiled-boot-prompt';
  GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;

  -- 2. The source: the bare role becomes the source leaf (step 1 left no compiled row under the bare role). A legacy
  --    `boot-prompt.compiled` ROLE left after step 1 is on a node no compile wrote (the type decided "compiled" before
  --    this change), so it is a source too. Every other legacy sub-kind `boot-prompt.<x>` becomes `prompt.boot.<x>`, the
  --    key step 5 gives its rulebook row, so a writer restriction on a sub-kind keeps governing it (#5461 Jonas P1-1).
  --    The rule spellings `boot-prompt.rule[.<x>]` are left to step 3. All of these were in the family before and are
  --    after, so no approval-entry trigger fires and every approval stays.
  UPDATE "nodes" n SET
    "role" = 'prompt.boot.source',
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE n."role" IN ('boot-prompt', 'boot-prompt.source', 'boot-prompt.compiled');
  GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;
  WITH renamed AS (
    UPDATE "nodes" n SET
      "role" = 'prompt.boot.' || substr(n."role", 13),
      "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
    WHERE n."role" LIKE 'boot-prompt.%' AND n."role" <> 'boot-prompt.rule' AND n."role" NOT LIKE 'boot-prompt.rule.%'
    RETURNING n."id")
  SELECT coalesce(array_agg("id"), '{}') INTO renamed_ids FROM renamed;
  total := total + cardinality(renamed_ids);
  UPDATE "nodes" n SET
    "node_type" = 'system',
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE (n."role" = 'prompt.boot.source' OR n."id" = ANY(renamed_ids)) AND n."node_type" = 'info';
  GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;

  -- 3. The rule joins the family, keeping the approval it had. Where the re-keyed approval-entry triggers are
  --    already installed (post-push.sql: the dev database, the test template, CI), they clear the approval hash of
  --    the node and of its revisions as it enters; on a production database the triggers still in place key on
  --    `boot-prompt` and clear nothing. Either way both hashes are remembered first and put back after, so the result
  --    is the same. The second write cannot clear again: the node is already in the family, so it is no longer an entry.
  --    A rule sub-kind (`boot-prompt-rule.<x>`, `boot-prompt.rule.<x>`) becomes `prompt.boot.rule.<x>`, the key step 5
  --    gives its rulebook row, and stays a rule (#5461 Jonas P1-1 and part-3 P2-2). Both legacy prefixes are 17
  --    characters, as is `prompt.boot.rule.`.
  SELECT coalesce(jsonb_object_agg(n."id", n."approval_hash"), '{}'::jsonb) INTO rule_approvals
    FROM "nodes" n WHERE (n."role" IN ('boot-prompt-rule', 'boot-prompt.rule') OR n."role" LIKE 'boot-prompt-rule.%' OR n."role" LIKE 'boot-prompt.rule.%') AND n."approval_hash" IS NOT NULL;
  SELECT coalesce(jsonb_object_agg(r."id", r."approval_hash"), '{}'::jsonb) INTO rule_revision_approvals
    FROM "node_revisions" r JOIN "nodes" n ON n."id" = r."node_id"
   WHERE (n."role" IN ('boot-prompt-rule', 'boot-prompt.rule') OR n."role" LIKE 'boot-prompt-rule.%' OR n."role" LIKE 'boot-prompt.rule.%') AND r."approval_hash" IS NOT NULL;
  WITH renamed AS (
    UPDATE "nodes" n SET
      "role" = CASE WHEN n."role" IN ('boot-prompt-rule', 'boot-prompt.rule') THEN 'prompt.boot.rule'
                    ELSE 'prompt.boot.rule.' || substr(n."role", 18) END,
      "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
    WHERE (n."role" IN ('boot-prompt-rule', 'boot-prompt.rule') OR n."role" LIKE 'boot-prompt-rule.%' OR n."role" LIKE 'boot-prompt.rule.%')
    RETURNING n."id")
  SELECT coalesce(array_agg("id"), '{}') INTO renamed_ids FROM renamed;
  total := total + cardinality(renamed_ids);
  UPDATE "nodes" n SET "approval_hash" = rule_approvals ->> n."id"
   WHERE rule_approvals ? n."id" AND n."approval_hash" IS NULL;
  UPDATE "node_revisions" r SET "approval_hash" = rule_revision_approvals ->> r."id"
   WHERE rule_revision_approvals ? r."id" AND r."approval_hash" IS NULL;
  UPDATE "nodes" n SET
    "node_type" = 'system',
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE (n."role" = 'prompt.boot.rule' OR n."id" = ANY(renamed_ids)) AND n."node_type" = 'info';
  GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;

  -- 3b. The retired node type `prompt`: such a node is type `system`; a node with no role gets the bare role `prompt`
  --     (an ordinary instruction node, outside `prompt.boot`), and a role it already carries is kept.
  UPDATE "nodes" n SET
    "node_type" = 'system',
    "role" = coalesce(n."role", 'prompt'),
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  WHERE n."node_type" = 'prompt';
  GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;

  -- 4. By loc, in an Agent's system memory or an install memory (the placement of boot-prompt-approval-invariants.sql).
  --    A script node gets its role where it has none; a node that already carries a chatbot role is only retyped;
  --    a node with any other role of its own is left entirely alone. A parent is retyped and gets no role.
  UPDATE "nodes" n SET
    "node_type" = 'system',
    "role" = CASE
      WHEN n."role" IS NOT NULL THEN n."role"
      WHEN n."loc" ~ '^conversations:[^:]+$' THEN 'chatbot.conversation'
      WHEN n."loc" ~ '^conversations:[^:]+:[^:]+$' THEN 'chatbot.stage'
      WHEN n."loc" ~ '^prompts:[^:]+:[^:]+(:.*)?$' THEN 'chatbot.prompt'
      ELSE NULL END,
    "revision_content_hash" = CASE WHEN n."revision_content_hash" = hadron_node_revision_state_hash(n) THEN 'refresh' ELSE n."revision_content_hash" END
  FROM "memories" m
  WHERE m."id" = n."memory_id" AND m."class" = 'system'
    AND (m."is_install_memory" OR EXISTS (SELECT 1 FROM "agents" a WHERE a."system_memory_id" = m."id"))
    AND n."node_type" IN ('info', 'system')
    AND (
      ((n."loc" IN ('boot', 'boot:rules', 'conversations', 'prompts') OR n."loc" ~ '^prompts:[^:]+$')
        AND n."role" IS NULL AND n."node_type" = 'info')
      OR
      ((n."loc" ~ '^conversations:[^:]+(:[^:]+)?$' OR n."loc" ~ '^prompts:[^:]+:[^:]+(:.*)?$')
        AND (n."role" IS NULL OR (n."node_type" = 'info' AND (n."role" = 'chatbot' OR n."role" LIKE 'chatbot.%'))))
    );
  GET DIAGNOSTICS moved = ROW_COUNT; total := total + moved;

  -- 5. The role rulebooks follow the nodes (see the table above). One row at a time, in key order, so a second old key
  --    that maps to a new key the first one took meets that row and only raises its level.
  FOR rule_row IN
    SELECT r."id", r."config_id" AS owner_id, r."role", r."writers"::text AS writers, r."enabled", r."strict_sub_roles", r."author_task_required" FROM "node_role_rules" r
     WHERE r."role" IN ('boot-prompt', 'boot-prompt-rule') OR r."role" LIKE 'boot-prompt.%' OR r."role" LIKE 'boot-prompt-rule.%'
     ORDER BY r."config_id", r."role"
  LOOP
    new_key := CASE
      WHEN rule_row."role" = 'boot-prompt' THEN 'prompt.boot'
      -- Follows the nodes: a compile wrote the bare role before this change, so a `boot-prompt.compiled` node was never a
      -- compiled prompt, and step 2 makes it a source (#5461 Jonas delta N1).
      WHEN rule_row."role" = 'boot-prompt.compiled' THEN 'prompt.boot.source'
      WHEN rule_row."role" = 'boot-prompt-rule' THEN 'prompt.boot.rule'
      WHEN rule_row."role" LIKE 'boot-prompt-rule.%' THEN 'prompt.boot.rule.' || substr(rule_row."role", 18)
      ELSE 'prompt.boot.' || substr(rule_row."role", 13) END;
    IF EXISTS (SELECT 1 FROM "node_role_rules" t WHERE t."config_id" = rule_row.owner_id AND t."role" = new_key) THEN
      UPDATE "node_role_rules" t SET
        "writers" = CASE WHEN (CASE rule_row.writers WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END) > (CASE t."writers"::text WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END) THEN rule_row.writers::"NodeRoleWriters" ELSE t."writers" END,
        "enabled" = true,
        "strict_sub_roles" = t."strict_sub_roles" OR rule_row."strict_sub_roles",
        "author_task_required" = t."author_task_required" OR rule_row."author_task_required",
        "revision" = t."revision" + 1, "updated_at" = now()
       WHERE t."config_id" = rule_row.owner_id AND t."role" = new_key AND rule_row."enabled"
         AND (NOT t."enabled" OR (CASE rule_row.writers WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END) > (CASE t."writers"::text WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END)
              OR (rule_row."strict_sub_roles" AND NOT t."strict_sub_roles")
              OR (rule_row."author_task_required" AND NOT t."author_task_required"));
    ELSE
      UPDATE "node_role_rules" t SET "role" = new_key, "revision" = t."revision" + 1, "updated_at" = now()
       WHERE t."id" = rule_row."id";
    END IF;
    total := total + 1;
  END LOOP;
  FOR rule_row IN
    SELECT r."id", r."template_id" AS owner_id, r."role", r."writers"::text AS writers, r."enabled", r."strict_sub_roles", r."author_task_required" FROM "memory_config_template_rules" r
     WHERE r."role" IN ('boot-prompt', 'boot-prompt-rule') OR r."role" LIKE 'boot-prompt.%' OR r."role" LIKE 'boot-prompt-rule.%'
     ORDER BY r."template_id", r."role"
  LOOP
    new_key := CASE
      WHEN rule_row."role" = 'boot-prompt' THEN 'prompt.boot'
      -- Follows the nodes: a compile wrote the bare role before this change, so a `boot-prompt.compiled` node was never a
      -- compiled prompt, and step 2 makes it a source (#5461 Jonas delta N1).
      WHEN rule_row."role" = 'boot-prompt.compiled' THEN 'prompt.boot.source'
      WHEN rule_row."role" = 'boot-prompt-rule' THEN 'prompt.boot.rule'
      WHEN rule_row."role" LIKE 'boot-prompt-rule.%' THEN 'prompt.boot.rule.' || substr(rule_row."role", 18)
      ELSE 'prompt.boot.' || substr(rule_row."role", 13) END;
    IF EXISTS (SELECT 1 FROM "memory_config_template_rules" t WHERE t."template_id" = rule_row.owner_id AND t."role" = new_key) THEN
      UPDATE "memory_config_template_rules" t SET
        "writers" = CASE WHEN (CASE rule_row.writers WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END) > (CASE t."writers"::text WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END) THEN rule_row.writers::"NodeRoleWriters" ELSE t."writers" END,
        "enabled" = true,
        "strict_sub_roles" = t."strict_sub_roles" OR rule_row."strict_sub_roles",
        "author_task_required" = t."author_task_required" OR rule_row."author_task_required"
       WHERE t."template_id" = rule_row.owner_id AND t."role" = new_key AND rule_row."enabled"
         AND (NOT t."enabled" OR (CASE rule_row.writers WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END) > (CASE t."writers"::text WHEN 'ADMIN' THEN 2 WHEN 'OWNER' THEN 1 ELSE 0 END)
              OR (rule_row."strict_sub_roles" AND NOT t."strict_sub_roles")
              OR (rule_row."author_task_required" AND NOT t."author_task_required"));
    ELSE
      UPDATE "memory_config_template_rules" t SET "role" = new_key WHERE t."id" = rule_row."id";
    END IF;
    total := total + 1;
  END LOOP;

  RAISE NOTICE '#5453 definition node roles: % row update(s)', total;
END
$definition_node_roles$;
