-- #5647: a boot-prompt source or rule is type system on every write. prisma/boot-prompt-part-type-invariants.sql
-- appended VERBATIM below (pinned by src/lib/bootPromptPartTypeMigration5647.test.ts). Schema only: no row is changed
-- here; a row #5453 left with another type is brought in line by its next write.

-- #5647 (cor:agt:040:05; Holger's rulings of 2026-11-27, section 3: "Yes, they should all be system.") — a boot-prompt
-- SOURCE or RULE is type `system` however it is written. The ONE source of this SQL: included verbatim by
-- prisma/post-push.sql (dev DB, test template, CI) after boot-prompt-approval-invariants.sql, whose
-- hadron_is_boot_prompt_role it calls, and copied verbatim into migration 20261201170000_boot_prompt_part_type (prod,
-- which does not run post-push.sql; pinned by src/lib/bootPromptPartTypeMigration5647.test.ts). Change it only
-- together with a new migration that carries the new text. Idempotent.
--
-- #5453 retyped the rows that existed; nothing kept a later write in line, so a create, an update or a Git sync could
-- give a source or rule another type. A trigger rather than a CHECK, because the acceptance (#5647) is that such a
-- write RESULTS in a `system` node: a Git sync cannot be refused (a refused file would be skipped and its row kept
-- out of step), and every surface that writes a node reaches this one statement. It fires on every insert and update,
-- so a row #5453 left with another type is brought in line by its next write.
--
-- The compiled role is left out: chk_nodes_compiled_boot_prompt_kind (boot-prompt-invariants.sql) REFUSES it on any
-- other type, and only a compile writes it. So is the retired type `compiled-boot-prompt`: the same CHECK refuses it on
-- every row, and a write that names it stays a loud refusal rather than being quietly made `system`. A role in `prompt.*` outside `prompt.boot.*` is an ordinary node and keeps
-- its type. The TypeScript twin is isBootPromptPartRole (src/lib/bootPrompt.ts).
--
-- Named so it fires before nodes_initialize_revision_content_hash (BEFORE triggers run in name order), so every later
-- trigger sees the type the row is stored with.
CREATE OR REPLACE FUNCTION hadron_boot_prompt_part_type() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  NEW.node_type := 'system';
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS boot_prompt_part_type ON "nodes";
CREATE TRIGGER boot_prompt_part_type
BEFORE INSERT OR UPDATE ON "nodes"
FOR EACH ROW
WHEN (hadron_is_boot_prompt_role(NEW.role) AND NEW.role IS DISTINCT FROM 'prompt.boot.compiled'
      AND NEW.node_type IS DISTINCT FROM 'system' AND NEW.node_type IS DISTINCT FROM 'compiled-boot-prompt')
EXECUTE FUNCTION hadron_boot_prompt_part_type();
