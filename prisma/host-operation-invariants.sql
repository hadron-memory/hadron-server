-- #1709 (Task Management T6): host operations and the record of host-key use.
-- Source of truth for these objects; the migration carries a byte-identical copy
-- (pinned by src/lib/hostOperations/invariants.test.ts) and post-push.sql includes this file.
-- Uses host_operation_token_ok from prisma/agent-task-matching-invariants.sql.

-- #4230 (S1b; #4251 blind P2, Peter #108855): the ONE grammar of a launcher model, used by the host assignment's stored
-- shape (prisma/host-assignment-invariants.sql) and by worker.start's argument check below, so every model an assignment
-- can hold is a model a start can carry: a host-operation token of at most 128 characters (S1a's shape; GLM-style names
-- such as z-ai/glm-4.6 included). The API's own rule for a new write is stricter (src/lib/hostOperations/assignments.ts).
CREATE OR REPLACE FUNCTION host_launcher_model_ok(t text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT host_operation_token_ok(t) AND length(t) <= 128 $$;

-- cor:agt:070:03 — the closed set of typed operations, each with exactly its own
-- arguments (#1709's T6 table, Proposed): no other key, and every name argument
-- a host-operation token. There is no free-form or shell type, and no argument
-- that could carry one. `workerId` is the operation's worker column.
CREATE OR REPLACE FUNCTION host_operation_args_ok(op_type text, args jsonb, op_worker_id text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  required text[];
  optional text[] := '{}';
  k text;
  v jsonb;
BEGIN
  IF jsonb_typeof(args) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  CASE op_type
    WHEN 'worktree.create' THEN required := ARRAY['workerId', 'repo', 'baseBranch', 'branchName', 'label'];
    -- #4230 (S1b, decision G1): a start may carry its assignment's typed launcher profile and its Agent's lifecycle,
    -- never a command.
    -- #4291 (S14): a start whose task names a generic tier carries the tier instead of a model.
    WHEN 'worker.start' THEN required := ARRAY['workerId', 'worktree', 'family']; optional := ARRAY['taskId', 'model', 'effort', 'accountProfile', 'lifecycle', 'tier'];
    WHEN 'worker.deliver' THEN required := ARRAY['workerId', 'sessionId', 'eventId'];
    WHEN 'worker.end' THEN required := ARRAY['workerId', 'sessionId'];
    WHEN 'worktree.remove' THEN required := ARRAY['workerId', 'worktree'];
    -- #2162 (cor:agt:050:27): reset a worker's context, a shed and never a session end.
    -- #4225: the task is named only when there is one (a context-cap reset has none), and the cause is a closed set.
    WHEN 'worker.reset-context' THEN required := ARRAY['workerId', 'sessionId', 'resetId']; optional := ARRAY['taskId', 'cause'];
    ELSE RETURN false;
  END CASE;
  FOREACH k IN ARRAY required LOOP
    IF NOT args ? k THEN RETURN false; END IF;
  END LOOP;
  FOR k, v IN SELECT * FROM jsonb_each(args) LOOP
    IF NOT (k = ANY (required) OR k = ANY (optional)) THEN RETURN false; END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'string' THEN RETURN false; END IF;
    IF k IN ('workerId', 'sessionId', 'eventId', 'taskId', 'resetId') THEN
      IF NOT (v #>> '{}') ~ '^[A-Za-z0-9_-]{1,64}$' THEN RETURN false; END IF;
    ELSIF k = 'cause' THEN
      IF NOT (v #>> '{}') IN ('task-end', 'context-cap') THEN RETURN false; END IF;
    ELSIF k = 'family' THEN
      IF NOT (v #>> '{}') ~ '^[a-z0-9][a-z0-9._-]{0,63}$' THEN RETURN false; END IF;
    ELSIF op_type = 'worker.start' AND k IN ('effort', 'accountProfile') THEN
      IF NOT (v #>> '{}') ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' THEN RETURN false; END IF;
    -- The model: the one launcher-model grammar the assignment store uses too (host_launcher_model_ok, above).
    ELSIF op_type = 'worker.start' AND k = 'model' THEN
      IF NOT host_launcher_model_ok(v #>> '{}') THEN RETURN false; END IF;
    ELSIF op_type = 'worker.start' AND k = 'lifecycle' THEN
      IF (v #>> '{}') NOT IN ('LONG_LIVED', 'SHORT_LIVED') THEN RETURN false; END IF;
    ELSIF op_type = 'worker.start' AND k = 'tier' THEN
      IF (v #>> '{}') NOT IN ('high', 'mid', 'low') THEN RETURN false; END IF;
    ELSIF NOT host_operation_token_ok(v #>> '{}') THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN args ->> 'workerId' = op_worker_id;
END;
$$;

-- cor:agt:070:02 — the status runs issued → collected → succeeded | failed
-- (`collected` Proposed by #1709). Each stage stamps its time and nothing
-- later's; a success may carry a typed result, a failure carries its reason
-- and no result. The issuer is a person, a worker through its session, or the
-- platform, and names exactly the ids that kind has.
ALTER TABLE host_operations DROP CONSTRAINT IF EXISTS chk_host_operations_shape;
ALTER TABLE host_operations ADD CONSTRAINT chk_host_operations_shape CHECK (
  host_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND
  host_operation_args_ok(type, args, worker_id) AND
  CASE status
    WHEN 'issued' THEN num_nonnulls(collected_at, finished_at, result, failure_reason) = 0
    WHEN 'collected' THEN collected_at IS NOT NULL AND num_nonnulls(finished_at, result, failure_reason) = 0
    -- #1881: an operation settled before any host collected it (its host lapsed, or its reason went away) has no
    -- collected_at; one collected keeps it.
    WHEN 'succeeded' THEN finished_at IS NOT NULL AND failure_reason IS NULL
      AND (result IS NULL OR jsonb_typeof(result) = 'object')
    WHEN 'failed' THEN finished_at IS NOT NULL AND result IS NULL
      AND failure_reason IS NOT NULL AND char_length(failure_reason) BETWEEN 1 AND 2000
    ELSE false
  END AND
  CASE issued_by
    WHEN 'user' THEN issued_by_user_id IS NOT NULL AND issued_by_worker_id IS NULL
    WHEN 'worker' THEN issued_by_worker_id IS NOT NULL
    WHEN 'platform' THEN num_nonnulls(issued_by_user_id, issued_by_worker_id, issued_by_agent_id) = 0
    ELSE false
  END
);

-- An operation is for a worker of its own App: no writer can queue one host's
-- work against another tenant's worker.
CREATE OR REPLACE FUNCTION host_operation_same_app() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM workers w WHERE w.id = NEW.worker_id AND w.app_id = NEW.app_id) THEN
    RAISE EXCEPTION 'host_operations: worker % is not in the operation''s App', NEW.worker_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_host_operations_same_app';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_host_operations_same_app ON host_operations;
CREATE TRIGGER trg_host_operations_same_app
  BEFORE INSERT ON host_operations
  FOR EACH ROW EXECUTE FUNCTION host_operation_same_app();

-- What was issued, to whom and by whom never changes, and the status only moves
-- forward: issued → collected → succeeded | failed. An operation is removed only
-- with its App or its worker (the cascades).
--
-- Limits, recorded on purpose: TRUNCATE fires no row trigger (the test-only
-- cleanup path), and the table owner can disable the trigger; this guards the
-- application, not a DB superuser.
CREATE OR REPLACE FUNCTION host_operation_forward_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM apps WHERE id = OLD.app_id) AND EXISTS (SELECT 1 FROM workers WHERE id = OLD.worker_id) THEN
      RAISE EXCEPTION 'A host operation is kept as the record of what was issued' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.id, NEW.app_id, NEW.host_id, NEW.type, NEW.args, NEW.worker_id, NEW.issued_by,
      NEW.issued_by_user_id, NEW.issued_by_worker_id, NEW.issued_by_agent_id, NEW.issued_at)
     IS DISTINCT FROM
     (OLD.id, OLD.app_id, OLD.host_id, OLD.type, OLD.args, OLD.worker_id, OLD.issued_by,
      OLD.issued_by_user_id, OLD.issued_by_worker_id, OLD.issued_by_agent_id, OLD.issued_at) THEN
    RAISE EXCEPTION 'A host operation''s type, arguments, host, worker and issuer never change' USING ERRCODE = '23514';
  END IF;
  -- #1881 (cor:agt:070:02, Holger #10765): nothing stays in flight forever. An operation never collected is settled
  -- by the platform when its host lapses or its reason goes away: failed, or (a worker.end whose session already
  -- ended, cor:agt:020:10) succeeded. It keeps no collected_at.
  IF NOT (
    (OLD.status = 'issued' AND NEW.status IN ('collected', 'succeeded', 'failed')) OR
    (OLD.status = 'collected' AND NEW.status IN ('succeeded', 'failed'))
  ) THEN
    RAISE EXCEPTION 'A host operation moves only issued → collected → succeeded | failed, or issued → succeeded | failed (was %, now %)', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'issued' AND NEW.status IN ('succeeded', 'failed') AND NEW.collected_at IS NOT NULL THEN
    RAISE EXCEPTION 'An operation settled before collection has no collected_at' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_host_operations_forward_only ON host_operations;
CREATE TRIGGER trg_host_operations_forward_only
  BEFORE UPDATE OR DELETE ON host_operations
  FOR EACH ROW EXECUTE FUNCTION host_operation_forward_only();

-- cor:agt:070:07 — every use of a host key is recorded, and the record is kept:
-- never changed, removed only with its key (the cascade).
ALTER TABLE host_key_uses DROP CONSTRAINT IF EXISTS chk_host_key_uses_shape;
ALTER TABLE host_key_uses ADD CONSTRAINT chk_host_key_uses_shape CHECK (
  action IN ('register', 'collect', 'report', 'availability', 'read', 'session', 'issue', 'deliver', 'stop', 'reset', 'terminal', 'checkpoint', 'sweep', 'wake_ack', 'task_write', 'signing', 'app_write', 'mcp') AND
  -- #5810: a task write is recorded only when it is REFUSED (no host key is admitted at those doors), so it carries a code and no count.
  (action <> 'task_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND
  -- #5815: a signing use (a request or withdrawal of a node, grant or selection signature), admitted or refused, is never counted.
  (action <> 'signing' OR count IS NULL) AND
  -- #5817: an App write is recorded only when it is REFUSED too (updateApp admits no key), so it carries a code and no count.
  (action <> 'app_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND
  -- #5814: an MCP tool call by an App key, answered or refused, is never counted (a tool's answer has no uniform row count).
  (action <> 'mcp' OR count IS NULL) AND
  host_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND
  (count IS NULL OR count >= 0) AND
  -- A refused report may name no operation it could see; an accepted one always names its own. #2162: so does a
  -- context-reset protocol step (`reset`).
  (CASE WHEN refused_code IS NULL THEN (action IN ('report', 'reset', 'checkpoint')) = (operation_id IS NOT NULL)
        ELSE (operation_id IS NULL OR action IN ('report', 'reset', 'checkpoint')) AND refused_code ~ '^[A-Z][A-Z0-9_]{0,63}$' END)
);

CREATE OR REPLACE FUNCTION host_key_use_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM app_keys WHERE id = OLD.app_key_id) THEN
      RAISE EXCEPTION 'Host key uses are append-only' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Host key uses are append-only' USING ERRCODE = '23514';
END;
$$;

DROP TRIGGER IF EXISTS trg_host_key_uses_append_only ON host_key_uses;
CREATE TRIGGER trg_host_key_uses_append_only
  BEFORE UPDATE OR DELETE ON host_key_uses
  FOR EACH ROW EXECUTE FUNCTION host_key_use_append_only();

-- cor:agt:050:10 — a request that a task's assignee end its session is open
-- until resolved once: the session ended, the platform issued worker.end for it
-- (naming that operation), or there was no live host. Its grace runs forward.
ALTER TABLE task_session_end_requests DROP CONSTRAINT IF EXISTS chk_task_session_end_requests_shape;
ALTER TABLE task_session_end_requests ADD CONSTRAINT chk_task_session_end_requests_shape CHECK (
  due_at >= requested_at AND
  ((resolved_at IS NULL) = (resolution IS NULL)) AND
  (resolution IS NULL OR resolution IN ('ended', 'end-issued', 'no-live-host')) AND
  ((resolution IS NOT DISTINCT FROM 'end-issued') = (operation_id IS NOT NULL))
);

-- #2771 (proposed cor:agt:070:09) — a worker's stored terminal report holds exactly the server-built keys and nothing
-- else (no screen text), with its closed value sets, so a write that bypasses the resolver cannot store more.
-- #4225 — plus the context size: contextTokens (a whole number from 1 to 2147483647) with contextMeasuredAt, or both
-- null. Both keys may be absent: a row stored before #4225 has neither.
-- #4247 — plus the outcome of a refused or failed relaunch: repair (RELAUNCH_REFUSED or RELAUNCH_FAILED), repairReason (from
-- that outcome's own set) and repairAttempt (a whole number from 1), all three or none, and only on a dark report. An
-- ABSENT key makes its test SQL NULL, which a CHECK passes, so the three-key branch is wrapped in COALESCE(..., false).
-- #4259 — the failure set gains SETUP_FAILED and VERIFY_FAILED.
-- #4558 (hadron-cli#2677) — the reason set gains no_screen (Orca gives no rendered screen for the
-- terminal) and multiple_terminals (more than one agent terminal bound to the worker). Both ride locked, as
-- unrecognized does: the stored status is unchanged and no terminal-status event follows (that event is not
-- built, cor:agt:050:11 slice S1c). Mirrors migration 20261120200000_worker_terminal_new_reasons.
-- #6402 (hadron-cli#3782) — the reason set gains draft_held (a chat delivery held because the prompt holds a draft).
-- Mirrors migration 20261214230000_worker_terminal_draft_held.
ALTER TABLE workers DROP CONSTRAINT IF EXISTS chk_workers_terminal_shape;
ALTER TABLE workers ADD CONSTRAINT chk_workers_terminal_shape CHECK (
  terminal IS NULL OR (
    jsonb_typeof(terminal) = 'object' AND
    terminal ?& ARRAY['host', 'status', 'prompt', 'reason', 'lastTurnAt', 'checkedAt', 'reportedAt'] AND
    (terminal - 'host' - 'status' - 'prompt' - 'reason' - 'lastTurnAt' - 'checkedAt' - 'reportedAt' - 'contextTokens' - 'contextMeasuredAt' - 'repair' - 'repairReason' - 'repairAttempt') = '{}'::jsonb AND
    jsonb_typeof(terminal -> 'host') = 'object' AND
    terminal -> 'host' ?& ARRAY['id', 'label'] AND
    ((terminal -> 'host') - 'id' - 'label') = '{}'::jsonb AND
    jsonb_typeof(terminal -> 'host' -> 'id') = 'string' AND
    jsonb_typeof(terminal -> 'host' -> 'label') = 'string' AND
    COALESCE((terminal ->> 'status') IN ('busy', 'idle', 'locked', 'dark'), false) AND
    COALESCE((terminal ->> 'prompt') IN ('empty', 'not_empty', 'menu', 'unknown'), false) AND
    (CASE WHEN (terminal ->> 'status') IN ('locked', 'dark')
          THEN COALESCE((terminal ->> 'reason') IN ('model_at_capacity', 'token_budget_exhausted', 'rate_limited', 'guardrail_triggered', 'menu_or_question', 'shed_staged_not_relaunched', 'unrecognized', 'no_turn_for_due_ticker', 'no_terminal', 'bare_shell', 'no_agent', 'no_screen', 'multiple_terminals', 'draft_held'), false)
          ELSE jsonb_typeof(terminal -> 'reason') = 'null' END) AND
    jsonb_typeof(terminal -> 'lastTurnAt') IN ('string', 'null') AND
    jsonb_typeof(terminal -> 'checkedAt') = 'string' AND
    jsonb_typeof(terminal -> 'reportedAt') = 'string' AND
    (CASE WHEN jsonb_typeof(terminal -> 'contextTokens') = 'number'
          THEN (terminal ->> 'contextTokens') ~ '^[1-9][0-9]{0,9}$' AND
               (terminal ->> 'contextTokens')::numeric <= 2147483647 AND
               COALESCE(jsonb_typeof(terminal -> 'contextMeasuredAt') = 'string', false)
          ELSE COALESCE(jsonb_typeof(terminal -> 'contextTokens'), 'null') = 'null' AND
               COALESCE(jsonb_typeof(terminal -> 'contextMeasuredAt'), 'null') = 'null' END) AND
    (NOT (terminal ?| ARRAY['repair', 'repairReason', 'repairAttempt']) OR
     COALESCE((terminal ->> 'status') = 'dark' AND
      jsonb_typeof(terminal -> 'repairAttempt') = 'number' AND
      (terminal ->> 'repairAttempt') ~ '^[1-9][0-9]{0,9}$' AND
      (terminal ->> 'repairAttempt')::numeric <= 2147483647 AND
      CASE (terminal ->> 'repair')
        WHEN 'RELAUNCH_REFUSED' THEN COALESCE((terminal ->> 'repairReason') IN ('IDENTITY_MISMATCH', 'DUPLICATE_AGENT', 'PAUSED', 'HALTED', 'LEAVE_ALONE', 'NO_LAUNCHER_PROFILE'), false)
        WHEN 'RELAUNCH_FAILED' THEN COALESCE((terminal ->> 'repairReason') IN ('LAUNCH_EXIT_NONZERO', 'TERMINAL_CREATE_REFUSED', 'TIMEOUT', 'SETUP_FAILED', 'VERIFY_FAILED'), false)
        ELSE false END, false))
  )
);
