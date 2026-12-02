-- #4856: a task's stated end conditions are words of the closed set; the empty list (every existing row) states none.
-- A NULL element is refused too (array_position), since a CHECK that evaluates to NULL passes. Duplicates are refused
-- by the write doors (a CHECK cannot hold a subquery).
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_tasks_end_conditions;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_end_conditions CHECK (
  end_conditions <@ ARRAY['pr_frozen', 'seats_started']::text[] AND array_position(end_conditions, NULL) IS NULL
);
