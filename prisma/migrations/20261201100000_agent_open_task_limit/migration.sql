-- An Agent's open-task limit (free for work, cor:agt:060:05; Holger, 2026-12-01): how many pending or started tasks the
-- platform's matcher lets one worker of the Agent hold. Default 1, so no existing Agent changes behaviour.
-- Additive: a constant default on a new column rewrites no row, and no data can refuse it.
-- AlterTable
ALTER TABLE "agents" ADD COLUMN "open_task_limit" INTEGER NOT NULL DEFAULT 1;

-- agent-task-matching-invariants.sql is the one definition; this migration carries its text.
ALTER TABLE agents DROP CONSTRAINT IF EXISTS chk_agents_open_task_limit;
ALTER TABLE agents ADD CONSTRAINT chk_agents_open_task_limit CHECK (open_task_limit BETWEEN 1 AND 100);
