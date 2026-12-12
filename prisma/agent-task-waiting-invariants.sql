-- #6207 (hrn:node:hadronmemory.com:specs:cor:agt:050:15, exception "A task waiting on a gate"; Holger QEA A, QEC B): a task's
-- waiting mark. One source, shared verbatim with migration 20261211160000_agent_task_waiting_mark (pinned by
-- src/modules/proj/lib/agentTasks/stallWaiting6207.test.ts). Idempotent: CREATE OR REPLACE, then drop-then-add.

-- The mark is a reason (1 to 2,000 characters, not blank) and an end time, set together and only on a started task. It is
-- not a status: the task stays started (cor:agt:050:02 untouched).
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_tasks_waiting_mark;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_waiting_mark CHECK (
  (waiting_reason IS NULL AND waiting_until IS NULL) OR
  (waiting_reason IS NOT NULL AND length(btrim(waiting_reason)) BETWEEN 1 AND 2000 AND waiting_until IS NOT NULL
    AND status::text = 'started')
);

-- QEC: the mark also ends when the task finishes, is cancelled or loses its assignee, in that same write. Every path that
-- moves a task out of `started` (finish, cancel, hand-back, any later writer) or changes its assignee (reassignment)
-- passes this trigger, so no resolver has to remember it, and the previous image (which does not know the columns) ends a
-- mark the same way. `waiting_ended_at` is that instant, or the mark's own end if it had already passed: the no-progress
-- window counts from the moment the wait ended. The columns hold naive UTC, so the clock is read AT TIME ZONE 'UTC'.
CREATE OR REPLACE FUNCTION agent_tasks_waiting_mark_end() RETURNS trigger AS $$
BEGIN
  IF OLD.waiting_reason IS NOT NULL AND NEW.waiting_reason IS NOT NULL AND (
    NEW.status::text IS DISTINCT FROM 'started'
    OR NEW.assignee_worker_id IS DISTINCT FROM OLD.assignee_worker_id
    OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id
  ) THEN
    NEW.waiting_ended_at := LEAST((clock_timestamp() AT TIME ZONE 'UTC'), NEW.waiting_until);
    NEW.waiting_reason := NULL;
    NEW.waiting_until := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

DROP TRIGGER IF EXISTS trg_agent_tasks_waiting_mark_end ON agent_tasks;
CREATE TRIGGER trg_agent_tasks_waiting_mark_end BEFORE UPDATE ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION agent_tasks_waiting_mark_end();
