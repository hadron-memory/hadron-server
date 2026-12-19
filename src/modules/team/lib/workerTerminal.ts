/**
 * #2771 (Worker.terminal; cor:agt:070:01, cor:dmo:050:11 Working-state row) — the one module that owns the
 * shape of a worker's stored terminal report.
 *
 * A host's on-host sweep classifies each registered worker's terminal and reports it. The server BUILDS the stored
 * object from the validated fields; nothing is stored as received, and no screen text of any kind is accepted or
 * stored (cor:agt:050:11; D-2026-10-16-005 amended, Holger R65). `reason` is therefore a closed code, never a line.
 *
 * The field decides ONE thing (#4933): the desired-start loop issues no start for a worker whose agent this host already
 * runs (`agentRunsOnAnyHost` in src/lib/desiredState/desiredStart.ts). It feeds no `checkStatus` (cor:agt:100:03 stays derived), no availability
 * (cor:agt:060:08), no matcher, no stall rule and no server alarm.
 *
 * #4225 S4a (epic #4229) — the report also carries the worker's context size: `contextTokens` (a count the host
 * measured locally) and `contextMeasuredAt`. Both or neither. A family the host cannot measure reports null, never 0,
 * and each stored report replaces the last one whole, so an unmeasured report leaves no stale size behind. Only the
 * number and the instant leave the host; no transcript text does. It is reported and shown, and enforces nothing
 * (the cap is S4b).
 */

/** The terminal states a host reports. */
export const TERMINAL_STATUSES = ['busy', 'idle', 'locked', 'dark'] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

/**
 * #4941 (cor:agt:070:01: a report's state is "busy, idle, locked or dark"): the statuses that show an agent on the
 * terminal. `dark` is the absent one. One list, so a status the CLI adds is a change to 070:01 and to this list first;
 * the exhaustive table test over TERMINAL_STATUSES (desiredStartAlreadyRunning4933.test.ts) fails until it is decided.
 */
export const AGENT_PRESENT_STATUSES: ReadonlySet<string> = new Set<TerminalStatus>(['busy', 'idle', 'locked']);

/** What the input prompt looked like. */
export const TERMINAL_PROMPTS = ['empty', 'not_empty', 'menu', 'unknown'] as const;
export type TerminalPrompt = (typeof TERMINAL_PROMPTS)[number];

/**
 * The closed reason codes (hadron-cli#1187). Required for `locked`/`dark`, null otherwise.
 * #4558 (hadron-cli#2677): `no_screen` (Orca gives no rendered screen) and `multiple_terminals` (more than one
 * agent terminal bound to the worker) join. The CLI reports both with `locked`, as it does `unrecognized`; like every
 * reason, the server accepts them with `locked` or `dark` (no pairing is enforced).
 * #6402 (hadron-cli#3782): `draft_held` joins — the host holds a chat delivery because the prompt holds a draft. The
 * roster shows the hold and nothing else follows from it. An agent is on the terminal, so it is NOT in
 * `AGENT_ABSENT_REASONS`. The same list lives in the
 * SDL enum `WorkerTerminalReason`, the CHECK on `workers.terminal` (`prisma/host-operation-invariants.sql` and its
 * migration copy) and the CLI contract — all change together.
 */
export const TERMINAL_REASONS = [
  'model_at_capacity',
  'token_budget_exhausted',
  'rate_limited',
  'guardrail_triggered',
  'menu_or_question',
  'shed_staged_not_relaunched',
  'unrecognized',
  'no_turn_for_due_ticker',
  'no_terminal',
  'bare_shell',
  'no_agent',
  'no_screen',
  'multiple_terminals',
  'draft_held',
] as const;
export type TerminalReason = (typeof TERMINAL_REASONS)[number];

/** Terminal reasons that say no agent is on the terminal, whatever the status (hadron-cli#1187 codes; #4941 moved here). */
export const AGENT_ABSENT_REASONS: ReadonlySet<string> = new Set<TerminalReason>(['no_terminal', 'bare_shell', 'no_agent']);

/**
 * The keys of the stored object, exactly. The DB CHECK on `workers.terminal` lists the same keys; it lets the two
 * context keys be absent, because a row stored before #4225 has neither.
 */
export const TERMINAL_KEYS = ['host', 'status', 'prompt', 'reason', 'lastTurnAt', 'checkedAt', 'reportedAt', 'contextTokens', 'contextMeasuredAt', 'repair', 'repairReason', 'repairAttempt'] as const;

/** #4225: the largest context size a report carries (GraphQL's Int range). The smallest is 1: unmeasured is null. */
export const CONTEXT_TOKENS_MAX = 2_147_483_647;

/** The most reports one call carries. */
export const TERMINAL_REPORT_MAX = 200;

/** How far ahead of the server's clock a host's `checkedAt` may be, in ms. */
export const TERMINAL_CHECKED_AT_SKEW_MS = 2 * 60 * 1000;

/** #4041 (V82): what a host did about a dark worker. */
export const TERMINAL_REPAIRS = ['RELAUNCHED', 'NO_SNAPSHOT', 'CAP_REACHED', 'RELAUNCH_REFUSED', 'RELAUNCH_FAILED'] as const;
export type TerminalRepair = (typeof TERMINAL_REPAIRS)[number];

/**
 * #4247 (for hadron-cli#2060): why a relaunch was refused (a safety pin declined it) or failed (it was tried and did not
 * come up). Closed sets, never text: each outcome takes only its own reasons.
 */
export const RELAUNCH_REFUSED_REASONS = ['IDENTITY_MISMATCH', 'DUPLICATE_AGENT', 'PAUSED', 'HALTED', 'LEAVE_ALONE', 'NO_LAUNCHER_PROFILE'] as const;
// #4259: SETUP_FAILED — the host could not prepare the launch (a setup or disk error), so the launcher never ran;
// VERIFY_FAILED — the launcher ran, but the host could not prove the agent came up.
export const RELAUNCH_FAILED_REASONS = ['LAUNCH_EXIT_NONZERO', 'TERMINAL_CREATE_REFUSED', 'TIMEOUT', 'SETUP_FAILED', 'VERIFY_FAILED'] as const;
export const TERMINAL_REPAIR_REASONS = [...RELAUNCH_REFUSED_REASONS, ...RELAUNCH_FAILED_REASONS] as const;
export type TerminalRepairReason = (typeof TERMINAL_REPAIR_REASONS)[number];

/** The stored object. */
export type WorkerTerminal = {
  host: { id: string; label: string };
  status: TerminalStatus;
  prompt: TerminalPrompt;
  reason: TerminalReason | null;
  lastTurnAt: string | null;
  checkedAt: string;
  reportedAt: string;
  /** #4225: null when the host could not measure this worker. Absent on a row stored before #4225. */
  contextTokens?: number | null;
  contextMeasuredAt?: string | null;
  /**
   * #4247: the host's repair outcome, stored for RELAUNCH_REFUSED and RELAUNCH_FAILED only, with the reason and attempt. The
   * keys are absent otherwise: RELAUNCHED, NO_SNAPSHOT and CAP_REACHED are not stored (#4041).
   */
  repair?: 'RELAUNCH_REFUSED' | 'RELAUNCH_FAILED';
  repairReason?: TerminalRepairReason;
  repairAttempt?: number;
};

/** One report as a host sends it. */
export type TerminalReportInput = {
  worker: string;
  status: string;
  prompt: string;
  reason?: string | null;
  lastTurnAt?: Date | string | null;
  checkedAt: Date | string;
  repair?: string | null;
  repairReason?: string | null;
  attempt?: number | null;
  contextTokens?: number | null;
  contextMeasuredAt?: Date | string | null;
};

/** A report that passed whole-batch validation. */
export type ValidTerminalReport = {
  worker: string;
  status: TerminalStatus;
  prompt: TerminalPrompt;
  reason: TerminalReason | null;
  lastTurnAt: Date | null;
  checkedAt: Date;
  /** #4041: stored for RELAUNCH_REFUSED and RELAUNCH_FAILED only (#4247); opens and ends the #5704 episode. Checked per worker, not per batch. */
  repair: TerminalRepair | null;
  /** #4247: with RELAUNCH_REFUSED or RELAUNCH_FAILED and nothing else. Not stored. */
  repairReason: TerminalRepairReason | null;
  attempt: number | null;
  /** #4225: both set or both null. */
  contextTokens: number | null;
  contextMeasuredAt: Date | null;
};

const KEY_SET = new Set<string>(['worker', 'status', 'prompt', 'reason', 'lastTurnAt', 'checkedAt', 'repair', 'repairReason', 'attempt', 'contextTokens', 'contextMeasuredAt']);

/**
 * #4041 (V82), #4247: is this report's repair outcome valid? Refused per worker (the rest of the batch stands), not for the
 * batch: only a dark report carries one. `attempt` (at least 1) goes with RELAUNCHED, RELAUNCH_REFUSED and RELAUNCH_FAILED
 * and nothing else; `repairReason` goes with the last two, from that outcome's own set, and nothing else.
 */
export function repairRefusal(
  r: Pick<ValidTerminalReport, 'status' | 'repair' | 'repairReason' | 'attempt'>,
): 'REPAIR_NOT_DARK' | 'REPAIR_ATTEMPT_INVALID' | 'REPAIR_REASON_INVALID' | null {
  if (r.repair === null) return r.attempt !== null ? 'REPAIR_ATTEMPT_INVALID' : r.repairReason !== null ? 'REPAIR_REASON_INVALID' : null;
  if (r.status !== 'dark') return 'REPAIR_NOT_DARK';
  const takesAttempt = r.repair === 'RELAUNCHED' || r.repair === 'RELAUNCH_REFUSED' || r.repair === 'RELAUNCH_FAILED';
  if (takesAttempt ? !(r.attempt !== null && Number.isSafeInteger(r.attempt) && r.attempt >= 1) : r.attempt !== null) return 'REPAIR_ATTEMPT_INVALID';
  const reasons: readonly string[] | null =
    r.repair === 'RELAUNCH_REFUSED' ? RELAUNCH_REFUSED_REASONS : r.repair === 'RELAUNCH_FAILED' ? RELAUNCH_FAILED_REASONS : null;
  if (reasons === null) return r.repairReason === null ? null : 'REPAIR_REASON_INVALID';
  return r.repairReason !== null && reasons.includes(r.repairReason) ? null : 'REPAIR_REASON_INVALID';
}

/** A batch refusal for one entry, naming its worker exactly as the sender wrote it (#6306; never resolved here). */
const refuse = (worker: string, message: string): { ok: false; message: string } => ({
  ok: false,
  message: `Report for worker "${worker}": ${message}`,
});

/**
 * Validate a whole batch (cor:agt:070:01): the sender's bugs refuse the batch and nothing is stored. Returns the first
 * problem as a message, or the validated reports. Pure: the caller owns the clock.
 */
export function validateTerminalBatch(
  reports: readonly TerminalReportInput[] | null | undefined,
  now: Date,
): { ok: true; reports: ValidTerminalReport[] } | { ok: false; message: string } {
  if (!Array.isArray(reports) || reports.length === 0) return { ok: false, message: 'reports must name at least one worker.' };
  if (reports.length > TERMINAL_REPORT_MAX) return { ok: false, message: `reports carries at most ${TERMINAL_REPORT_MAX} entries.` };
  const seen = new Set<string>();
  const out: ValidTerminalReport[] = [];
  for (const r of reports) {
    if (!r || typeof r !== 'object') return { ok: false, message: 'Each report must be an object.' };
    for (const k of Object.keys(r)) if (!KEY_SET.has(k)) return { ok: false, message: `A report has no field "${k}".` };
    if (typeof r.worker !== 'string' || r.worker.length === 0) return { ok: false, message: 'Each report names a worker.' };
    if (seen.has(r.worker)) return { ok: false, message: `Worker "${r.worker}" is reported at most once per call.` };
    seen.add(r.worker);
    if (!(TERMINAL_STATUSES as readonly string[]).includes(r.status)) return refuse(r.worker, 'status is not a known terminal state.');
    if (!(TERMINAL_PROMPTS as readonly string[]).includes(r.prompt)) return refuse(r.worker, 'prompt is not a known prompt state.');
    const needsReason = r.status === 'locked' || r.status === 'dark';
    const reason = r.reason ?? null;
    if (needsReason && reason === null) return refuse(r.worker, 'A locked or dark report carries a reason code.');
    if (!needsReason && reason !== null) return refuse(r.worker, 'A busy or idle report carries no reason.');
    if (reason !== null && !(TERMINAL_REASONS as readonly string[]).includes(reason)) {
      return refuse(r.worker, 'reason is not one of the closed codes.');
    }
    const checkedAt = r.checkedAt instanceof Date ? r.checkedAt : new Date(r.checkedAt);
    if (Number.isNaN(checkedAt.getTime())) return refuse(r.worker, 'checkedAt is not a time.');
    if (checkedAt.getTime() > now.getTime() + TERMINAL_CHECKED_AT_SKEW_MS) return refuse(r.worker, 'checkedAt is in the future.');
    let lastTurnAt: Date | null = null;
    if (r.lastTurnAt !== null && r.lastTurnAt !== undefined) {
      const turn = r.lastTurnAt instanceof Date ? r.lastTurnAt : new Date(r.lastTurnAt);
      if (Number.isNaN(turn.getTime())) return refuse(r.worker, 'lastTurnAt is not a time.');
      if (turn.getTime() > checkedAt.getTime()) return refuse(r.worker, 'lastTurnAt is after checkedAt.');
      lastTurnAt = turn;
    }
    const repair = r.repair ?? null;
    if (repair !== null && !(TERMINAL_REPAIRS as readonly string[]).includes(repair)) return refuse(r.worker, 'repair is not one of the closed outcomes.');
    const repairReason = r.repairReason ?? null;
    if (repairReason !== null && !(TERMINAL_REPAIR_REASONS as readonly unknown[]).includes(repairReason)) return refuse(r.worker, 'repairReason is not one of the closed reasons.');
    // #4225: a size is a whole number from 1 (unmeasured is null, never 0) with the instant it was measured.
    const contextTokens = r.contextTokens ?? null;
    let contextMeasuredAt: Date | null = null;
    if (contextTokens !== null && !(Number.isSafeInteger(contextTokens) && contextTokens >= 1 && contextTokens <= CONTEXT_TOKENS_MAX)) {
      return refuse(r.worker, `contextTokens is a whole number from 1 to ${CONTEXT_TOKENS_MAX}, or null when the host cannot measure it.`);
    }
    if (r.contextMeasuredAt !== null && r.contextMeasuredAt !== undefined) {
      if (contextTokens === null) return refuse(r.worker, 'contextMeasuredAt goes with contextTokens.');
      const measured = r.contextMeasuredAt instanceof Date ? r.contextMeasuredAt : new Date(r.contextMeasuredAt);
      if (Number.isNaN(measured.getTime())) return refuse(r.worker, 'contextMeasuredAt is not a time.');
      if (measured.getTime() > now.getTime() + TERMINAL_CHECKED_AT_SKEW_MS) return refuse(r.worker, 'contextMeasuredAt is in the future.');
      contextMeasuredAt = measured;
    } else if (contextTokens !== null) {
      return refuse(r.worker, 'contextTokens carries contextMeasuredAt.');
    }
    out.push({
      worker: r.worker, status: r.status as TerminalStatus, prompt: r.prompt as TerminalPrompt, reason: reason as TerminalReason | null,
      lastTurnAt, checkedAt, repair: repair as TerminalRepair | null, repairReason: repairReason as TerminalRepairReason | null, attempt: r.attempt ?? null,
      contextTokens, contextMeasuredAt,
    });
  }
  return { ok: true, reports: out };
}

/** Build the stored object. `host` is the key's host and its registration's label, never the request's. */
export function buildWorkerTerminal(r: ValidTerminalReport, host: { id: string; label: string }, reportedAt: Date): WorkerTerminal {
  return {
    host: { id: host.id, label: host.label },
    status: r.status,
    prompt: r.prompt,
    reason: r.reason,
    lastTurnAt: r.lastTurnAt ? r.lastTurnAt.toISOString() : null,
    checkedAt: r.checkedAt.toISOString(),
    reportedAt: reportedAt.toISOString(),
    contextTokens: r.contextTokens,
    contextMeasuredAt: r.contextMeasuredAt ? r.contextMeasuredAt.toISOString() : null,
    ...((r.repair === 'RELAUNCH_REFUSED' || r.repair === 'RELAUNCH_FAILED') && r.repairReason !== null && r.attempt !== null
      ? { repair: r.repair, repairReason: r.repairReason, repairAttempt: r.attempt }
      : {}),
  };
}

/** The stored object as read back: the ISO strings the server wrote. */
export type StoredWorkerTerminal = WorkerTerminal;

/** The GraphQL view of a stored report: the same object with its instants as Dates, or null. */
export function workerTerminalView(t: StoredWorkerTerminal | null | undefined) {
  if (!t) return null;
  return {
    host: t.host,
    status: t.status,
    prompt: t.prompt,
    reason: t.reason,
    lastTurnAt: t.lastTurnAt ? new Date(t.lastTurnAt) : null,
    checkedAt: new Date(t.checkedAt),
    reportedAt: new Date(t.reportedAt),
    contextTokens: t.contextTokens ?? null,
    contextMeasuredAt: t.contextMeasuredAt ? new Date(t.contextMeasuredAt) : null,
    repair: t.repair ?? null,
    repairReason: t.repairReason ?? null,
    repairAttempt: t.repairAttempt ?? null,
  };
}
