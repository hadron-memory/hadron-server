-- #5704 (Holger QAI, answer A): the relaunch-stuck alarm's per-App limit, and its episodes. Additive; nothing here refuses on data.
ALTER TABLE "agent_task_stall_schedule" ADD COLUMN "relaunch_alarm_minutes" INTEGER;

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

-- #5704 (Holger QAI, answer A) — relaunch-stuck episodes: a host reports it cannot bring a worker back. At most ONE open
-- episode per worker; the alarm is raised later by the stall pass, so `event_id` is NULL until then and unique after.
CREATE TABLE IF NOT EXISTS relaunch_stuck_episodes (
  id            TEXT PRIMARY KEY,
  app_id        TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE ON UPDATE CASCADE,
  worker_id     TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE ON UPDATE CASCADE,
  event_id      TEXT UNIQUE REFERENCES agent_team_events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  repair        TEXT NOT NULL,
  repair_reason TEXT,
  opened_at     TIMESTAMP(3) NOT NULL,
  ended_at      TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS relaunch_stuck_episodes_app_id_ended_at_idx ON relaunch_stuck_episodes (app_id, ended_at);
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
