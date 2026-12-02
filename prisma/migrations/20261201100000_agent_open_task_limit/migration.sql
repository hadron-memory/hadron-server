-- An Agent's open-task limit (free for work, cor:agt:060:05; Holger, 2026-12-01): how many pending or started tasks the
-- platform's matcher lets one worker of the Agent hold. Default 1, so no existing Agent changes behaviour.
-- Additive: a constant default on a new column rewrites no row, and no data can refuse it.
-- AlterTable
ALTER TABLE "agents" ADD COLUMN "open_task_limit" INTEGER NOT NULL DEFAULT 1;

-- agent-task-matching-invariants.sql is the one definition. 20261014010000_host_registration_worktrees carries the file
-- up to the open-task-limit section; this migration ends with that section verbatim (both pinned by
-- src/lib/agentTasks/invariants.test.ts). Only the new constraint: re-creating the file's functions here would reset the
-- search_path the #5096 guard migrations pinned on them.

-- An Agent's open-task limit (free for work, cor:agt:060:05; Holger, 2026-12-01): how many pending or started tasks the
-- matcher lets one worker of the Agent hold. A whole number from 1 (the default, today's rule) to 100.
ALTER TABLE agents DROP CONSTRAINT IF EXISTS chk_agents_open_task_limit;
ALTER TABLE agents ADD CONSTRAINT chk_agents_open_task_limit CHECK (open_task_limit BETWEEN 1 AND 100);
