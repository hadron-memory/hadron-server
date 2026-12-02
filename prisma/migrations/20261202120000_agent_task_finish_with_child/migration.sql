-- #5910: AgentTask.finishWithChild. Additive and expand-safe: a NOT NULL column with a constant default is a
-- catalog-only change in Postgres 11+, so every existing row reads false and no row is rewritten. Old readers ignore
-- the column; a rollback of the code leaves it in place and nothing reads it (a task already finished by it stays
-- finished).
ALTER TABLE "agent_tasks" ADD COLUMN "finish_with_child" BOOLEAN NOT NULL DEFAULT false;
