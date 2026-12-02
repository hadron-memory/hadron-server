-- #4856: AgentTask.endConditions. Additive and expand-safe: a column with a constant default is a catalog-only change in
-- Postgres 11+, so every existing row reads the empty list (no stated condition: it finishes as before). Nullable, as
-- Prisma's push makes a String[] (the migration-replay comparison): the code reads NULL as the empty list, and every
-- write door stores a list. The CHECK below scans agent_tasks once to validate; every row holds the default, so it
-- passes. Old readers ignore the column; a rollback of the code leaves it in place and nothing reads it.
ALTER TABLE "agent_tasks" ADD COLUMN "end_conditions" TEXT[] DEFAULT ARRAY[]::TEXT[];
-- #4856: a task's stated end conditions are words of the closed set; the empty list (every existing row) states none.
-- A NULL element is refused too (array_position), since a CHECK that evaluates to NULL passes. Duplicates are refused
-- by the write doors (a CHECK cannot hold a subquery).
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_tasks_end_conditions;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_end_conditions CHECK (
  end_conditions <@ ARRAY['pr_frozen', 'seats_started']::text[] AND array_position(end_conditions, NULL) IS NULL
);
