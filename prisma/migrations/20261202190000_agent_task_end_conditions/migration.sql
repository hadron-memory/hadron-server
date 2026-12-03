-- #4856: AgentTask.endConditions. Additive and expand-safe: a column with a constant default is a catalog-only change in
-- Postgres 11+, so every existing row reads the empty list (no stated condition: it finishes as before). Nullable, as
-- Prisma's push makes a String[] (the migration-replay comparison): the code reads NULL as the empty list, and every
-- write door stores a list. Old readers ignore the column; a rollback of the code leaves it in place and nothing reads it.
--
-- agent_tasks is written by every task operation, so nothing here scans it under a lock that blocks writes (#2944,
-- #5077 precedent): the CHECK is added NOT VALID (a brief lock, checked on new writes from then on) and
-- 20261202190100 validates it alone. Every existing row holds the default, so nothing can fail it (no HDPRF preflight).
ALTER TABLE "agent_tasks" ADD COLUMN "end_conditions" TEXT[] DEFAULT ARRAY[]::TEXT[];
-- #4856: a task's stated end conditions are words of the closed set; the empty list (every existing row) states none.
-- A NULL element is refused too (array_position), since a CHECK that evaluates to NULL passes. Duplicates are refused
-- by the write doors (a CHECK cannot hold a subquery). The expression is the one in
-- prisma/agent-task-end-conditions-invariants.sql (post-push), pinned equal by src/lib/agentTasks/invariants.test.ts.
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_tasks_end_conditions;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_end_conditions CHECK (
  end_conditions <@ ARRAY['pr_frozen', 'seats_started']::text[] AND array_position(end_conditions, NULL) IS NULL
) NOT VALID;
