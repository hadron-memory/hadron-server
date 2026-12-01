-- #5704 (Holger QAI, answer A): the relaunch-stuck alarm's per-App limit, and its episodes. Additive; nothing here refuses on data.
ALTER TABLE "agent_task_stall_schedule" ADD COLUMN "relaunch_alarm_minutes" INTEGER;

-- The episodes: prisma/relaunch-stuck-invariants.sql, verbatim.
-- #5704 (Holger QAI, answer A) — relaunch-stuck episodes: a host reports it cannot bring a worker back. At most ONE open
-- episode per worker; the alarm is raised later by the stall pass, so `event_id` is NULL until then and unique after.
CREATE TABLE IF NOT EXISTS relaunch_stuck_episodes (
  id            TEXT PRIMARY KEY,
  app_id        TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE ON UPDATE CASCADE,
  worker_id     TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE ON UPDATE CASCADE,
  event_id      TEXT REFERENCES agent_team_events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  repair        TEXT NOT NULL,
  repair_reason TEXT,
  opened_at     TIMESTAMP(3) NOT NULL,
  ended_at      TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS relaunch_stuck_episodes_app_id_ended_at_idx ON relaunch_stuck_episodes (app_id, ended_at);
-- A unique INDEX, not a UNIQUE constraint: the shape (and name) Prisma's @unique gives under push, so replay and push agree.
CREATE UNIQUE INDEX IF NOT EXISTS relaunch_stuck_episodes_event_id_key ON relaunch_stuck_episodes (event_id);
-- The closed codes of src/lib/workerTerminal.ts: a refusal or failure carries a reason of its own set, the other two none.
ALTER TABLE relaunch_stuck_episodes DROP CONSTRAINT IF EXISTS chk_relaunch_stuck_episodes_shape;
ALTER TABLE relaunch_stuck_episodes ADD CONSTRAINT chk_relaunch_stuck_episodes_shape CHECK (
  (ended_at IS NULL OR ended_at >= opened_at) AND (
    (repair = 'RELAUNCH_REFUSED' AND repair_reason IN ('IDENTITY_MISMATCH', 'DUPLICATE_AGENT', 'NO_LAUNCHER_PROFILE'))
    OR (repair = 'RELAUNCH_FAILED' AND repair_reason IN ('LAUNCH_EXIT_NONZERO', 'TERMINAL_CREATE_REFUSED', 'TIMEOUT', 'SETUP_FAILED', 'VERIFY_FAILED'))
    OR (repair IN ('CAP_REACHED', 'NO_SNAPSHOT') AND repair_reason IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS relaunch_stuck_episodes_one_open_uniq ON relaunch_stuck_episodes (worker_id) WHERE ended_at IS NULL;

-- #1162: the episode's worker column is a typed Worker reference, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "relaunch_stuck_episodes";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "relaunch_stuck_episodes"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');

-- The current stall invariants (the new column's range), verbatim; pinned by src/lib/agentTasks/invariants.test.ts.

-- #1706 (Task Management T2): stall alarms, their wakes, availability for work,
-- and per-App stall windows.
-- Source of truth for these objects; the migration carries a byte-identical copy
-- (pinned by src/lib/agentTasks/invariants.test.ts) and post-push.sql includes this file.

-- cor:agt:050:13 — an episode key belongs to a stall alarm on a task. The
-- unique index agent_team_events_episode_uniq (task_id, type, episode_start)
-- is what makes one alarm per episode hold; this keeps the key off every
-- other event. IS NOT NULL, not = 'alarm': the T1 shape CHECK already pins
-- severity to NULL or 'alarm', and a NULL comparison would pass a CHECK.
ALTER TABLE agent_team_events DROP CONSTRAINT IF EXISTS chk_agent_team_events_episode;
ALTER TABLE agent_team_events ADD CONSTRAINT chk_agent_team_events_episode CHECK (
  episode_start IS NULL OR (severity IS NOT NULL AND task_id IS NOT NULL AND chain IS NOT NULL)
);

-- cor:agt:050:19 — a wake is one owner of the alarm's chain; it is woken no
-- earlier than it falls due. #2200 (R196): a row whose alarm's own episode
-- ended is closed (ended_at), and a row is woken or ended, never both.
ALTER TABLE agent_team_alarm_schedule DROP CONSTRAINT IF EXISTS chk_agent_team_alarm_schedule_shape;
ALTER TABLE agent_team_alarm_schedule ADD CONSTRAINT chk_agent_team_alarm_schedule_shape CHECK (
  chain_index >= 0 AND (woken_at IS NULL OR woken_at >= due_at) AND (ended_at IS NULL OR woken_at IS NULL)
);

-- cor:agt:060:02 — available or unavailable; a reason only when unavailable
-- (Proposed), from the closed set (`held` was dropped, team chat #7449); an
-- `until` only on an unavailable record; one of cor:agt:060:08's setters
-- (`reports-to`, #1759: the worker it reports to, clearing a stall), or
-- `lapse` (#1766): the platform recording that an `until` passed. #1709: a
-- record a host set names that host, and only such a record does; a host
-- marks only out of tokens or host down, or clears its own mark.
ALTER TABLE worker_availability DROP CONSTRAINT IF EXISTS chk_worker_availability_shape;
ALTER TABLE worker_availability ADD CONSTRAINT chk_worker_availability_shape CHECK (
  CASE state
    WHEN 'available' THEN reason IS NULL AND until IS NULL
    WHEN 'unavailable' THEN reason IS NOT NULL AND reason IN ('stalled', 'out-of-tokens', 'host-down', 'other', 'resetting')
    ELSE false
  END AND
  set_by IN ('worker', 'holder', 'app-manager', 'reports-to', 'stall-rule', 'host', 'lapse', 'context-reset') AND
  ((set_by = 'host') = (set_by_host_id IS NOT NULL)) AND
  (set_by <> 'host' OR state = 'available' OR reason IN ('out-of-tokens', 'host-down')) AND
  -- #2162 (cor:agt:050:27): only the platform's reset writes `resetting`, an unavailable mark it sets is always that,
  -- and only that mark ends on activity after the old agent stopped. The reset may also write the mark's release.
  ((reason IS NOT DISTINCT FROM 'resetting') = (set_by = 'context-reset' AND state = 'unavailable')) AND
  (clears_on_activity_after IS NULL OR reason = 'resetting') AND
  -- The mark names the reset that claimed it, and only the mark does (#2255 review: a reset touches only its own).
  ((context_reset_id IS NOT NULL) = (reason IS NOT DISTINCT FROM 'resetting'))
);

-- cor:agt:060:03 — the same state / reason shape per App and model family; a
-- family is a lowercase token (cor:agt:060:04).
ALTER TABLE model_family_availability DROP CONSTRAINT IF EXISTS chk_model_family_availability_shape;
ALTER TABLE model_family_availability ADD CONSTRAINT chk_model_family_availability_shape CHECK (
  family ~ '^[a-z0-9][a-z0-9._-]{0,63}$' AND
  CASE state
    WHEN 'available' THEN reason IS NULL AND until IS NULL
    WHEN 'unavailable' THEN reason IS NOT NULL AND reason IN ('stalled', 'out-of-tokens', 'host-down', 'other')
    ELSE false
  END
);

-- cor:agt:050:14–:17 "What Can Change" — a window is a positive number of
-- minutes, at most a week; NULL means the platform default. cor:agt:070:01
-- (#1763; Holger, team chat #10405): the host-registration lapse is a whole
-- number of check-ins from 2 to 10; NULL means the default, 3. cor:agt:050:10
-- (#1709): the grace before the platform ends a finished task's session is 1
-- to 1440 minutes; NULL means the default, 10. #5704: the relaunch-stuck alarm's limit
-- is 1 to 10080 minutes; NULL means the default, 60.
ALTER TABLE agent_task_stall_schedule DROP CONSTRAINT IF EXISTS chk_agent_task_stall_schedule_range;
ALTER TABLE agent_task_stall_schedule ADD CONSTRAINT chk_agent_task_stall_schedule_range CHECK (
  (not_started_minutes IS NULL OR not_started_minutes BETWEEN 1 AND 10080) AND
  (no_progress_minutes IS NULL OR no_progress_minutes BETWEEN 1 AND 10080) AND
  (owner_reaction_minutes IS NULL OR owner_reaction_minutes BETWEEN 1 AND 10080) AND
  (assignment_minutes IS NULL OR assignment_minutes BETWEEN 1 AND 10080) AND
  (host_lapse_check_ins IS NULL OR host_lapse_check_ins BETWEEN 2 AND 10) AND
  (session_end_grace_minutes IS NULL OR session_end_grace_minutes BETWEEN 1 AND 1440) AND
  (host_report_timeout_minutes IS NULL OR host_report_timeout_minutes BETWEEN 5 AND 1440) AND
  (relaunch_alarm_minutes IS NULL OR relaunch_alarm_minutes BETWEEN 1 AND 10080)
);

