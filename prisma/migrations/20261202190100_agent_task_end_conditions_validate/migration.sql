-- #4856: validate the NOT VALID CHECK added by 20261202190000 (a task's stated end conditions are words of the closed
-- set). VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE on agent_tasks, so reads and writes continue while it scans.
-- Every existing row holds the default empty list, so no row can fail it. One statement, so it runs alone. After this
-- the constraint matches the one post-push.sql builds, so a replay from empty and a push agree.
ALTER TABLE "agent_tasks" VALIDATE CONSTRAINT "chk_agent_tasks_end_conditions";
