/**
 * #1706 (Task Management T2) — the four stall rules, the alarm they raise once
 * per episode, and the owner chain the alarm climbs (cor:agt:050:12–:20).
 *
 * | Rule              | Condition                                         | Default | Spec        |
 * |-------------------|---------------------------------------------------|---------|-------------|
 * | not-started       | pending, assigned, past start-by or the window     | 15 min  | 050:14      |
 * | no-progress       | started, no open child, no assignee activity       | 60 min  | 050:15      |
 * | owner-unreactive  | a child finished or cancelled; no activity by the | 20 min  | 050:16 (r2) |
 * |                   | parent's assignee (the child's owner)              |         |             |
 * | unassignable      | queued: pending with no assignee                   | 30 min  | 050:17      |
 * | finish-by         | a finish-by time passed, task neither finished nor | (none)  | 050:14      |
 *                       cancelled; it replaces the four rules above while set (#2648)
 *
 * EPISODES (cor:agt:050:13, Proposed). An episode's key is (task, rule,
 * episode start), and the episode start is the instant of the MOVE that began
 * the condition — the assignment, the start, the child's finish, the last
 * activity — never the evaluator's clock. Two passes, on one instance or two,
 * therefore compute the same key, and the unique index on that key
 * (agent_team_events_episode_app_uniq, which carries the App) admits one alarm. A move by the task gives
 * the condition a new start, which is a new episode. Per rule:
 *   - not-started: the assignment (`assignedAt`). The deadline is an explicit
 *     `startBy` when it is later than the assignment, else the window counted
 *     from it — so a reassignment past `startBy` gets a fresh window (050:14
 *     edge case, #1706 interim).
 *   - no-progress: the latest of the start, the latest assignment (a
 *     reassignment while started, 050:15 edge case), the moment the last open
 *     child ended (050:15 edge case), the assignee's last activity, and its
 *     latest still-working note (`task.progress`; cor:agt:050:12).
 *   - owner-unreactive: the EARLIEST child end (finish or cancel, #1760) after
 *     the CHILD'S OWNER last acted (#1831: its own session activity only; a
 *     move on the parent, such as a reassignment, start or progress, is no
 *     reaction). A second child ending in the same silence is the same episode:
 *     the condition has held since the first.
 *   - unassignable: when the task entered its current queue stint — its latest
 *     `assignment.queued` event (#1754: make-ready re-queues a parked task),
 *     falling back to creation for rows seeded past the resolvers.
 *
 * ACTIVITY is cor:agt:050:12: the worker's sessions, through the one SQL
 * derivation the roster uses (`loadWorkersActivity`, lib/sessionActivity.ts's
 * database twin), plus its latest `task.progress` on the task. A person has no
 * session, so only their still-working notes and moves count (#1706 interim,
 * 050:12 open question). Someone else reading the task is not activity (050:15 S3).
 *
 * RAISING re-evaluates under a FOR SHARE lock on the task: a T1 move holds the
 * task FOR UPDATE, so it either committed before the lock (and the
 * re-evaluation sees it) or waits for the alarm. Session activity is not
 * locked; a call landing in the same instant as the alarm can lose that race,
 * and the alarm stands.
 *
 * Interim readings carried from the issue until Holger rules: no alarm on
 * an ended parent (it is not open, so it is never evaluated); a root task's
 * chain ends at its owner (050:18 open question); escalation steps by the
 * alarm's own window (050:19, Proposed).
 */

import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { type Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { loadWorkersActivity } from '../../../platform/api/graphql/schema/resolvers.worker.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { loadLastGapEnd } from './stallGap.js';
import { ASSIGNED_EVENT_TYPES, ASSIGNEE_CLEARED_EVENT_TYPES, LEAD_CADENCE_EVENT_TYPES, PASSIVE_EVENT_TYPES, RELAUNCH_STUCK_EVENT_TYPE, appendAlarmEvent, type AlarmChain, type AlarmEventType, type TaskParty } from './events.js';
import { heldWorkerSql } from '../../../team/lib/agentTasks/hostDelivery.js';
import { markStalled } from './availability.js';
import { ACTIVITY_ENDED_ALARM_TYPES } from './activityMarks.js';
import { appManagerUserIds } from '../../../platform/lib/auth/appManagement.js';
import { isSerializationFailure } from '../../../../shared/lib/agentTasks/serializationFailure.js';

// #3539: the predicate moved to a leaf so postLimit does not reach this module; the old name stays exported from here.
export { isSerializationFailure };

export const STALL_RULES = ['not-started', 'no-progress', 'owner-unreactive', 'unassignable', 'finish-by'] as const;
export type StallRule = (typeof STALL_RULES)[number];

/** Each rule's alarm type (cor:agt:050:11). */
export const STALL_EVENT_TYPE: Record<StallRule, AlarmEventType> = {
  'not-started': 'stall.not-started',
  'no-progress': 'stall.no-progress',
  'owner-unreactive': 'stall.owner-unreactive',
  unassignable: 'assignment.unassignable',
  'finish-by': 'stall.finish-by',
};

/** The App's stall windows, in minutes. */
export type StallWindows = {
  notStartedMinutes: number;
  noProgressMinutes: number;
  ownerReactionMinutes: number;
  assignmentMinutes: number;
  /**
   * #6207 (cor:agt:050:15 "What Can Change", Holger QEC B): the latest a waiting mark may end, in minutes from when it is
   * set, and the end of a mark set with none. Not a stall window: no rule's alarm is due after it.
   */
  waitingMaxMinutes: number;
};

/** The platform defaults (Holger, 2026-10-08, D-2026-10-07-002) — tunables per App, not contract. */
export const STALL_WINDOW_DEFAULTS: StallWindows = {
  notStartedMinutes: 15,
  noProgressMinutes: 60,
  ownerReactionMinutes: 20,
  assignmentMinutes: 30,
  waitingMaxMinutes: 1440,
};

const RULE_WINDOW: Record<StallRule, keyof StallWindows> = {
  'not-started': 'notStartedMinutes',
  'no-progress': 'noProgressMinutes',
  'owner-unreactive': 'ownerReactionMinutes',
  unassignable: 'assignmentMinutes',
  // #2648: the finish-by alarm has no window of its own (it fires at the deadline). Its windowMinutes is only the
  // cor:agt:050:19 escalation step, which climbs "as the other stall alarms do"; the no-progress window is the one
  // for work in flight. A reading, not a ruling: listed on the PR.
  'finish-by': 'noProgressMinutes',
};

const MINUTE = 60_000;
const OPEN_STATUSES = ['pending', 'started'];

/** An App's effective windows: its stored overrides over the defaults. */
export function effectiveWindows(row: Partial<Record<keyof StallWindows, number | null>> | null | undefined): StallWindows {
  return {
    notStartedMinutes: row?.notStartedMinutes ?? STALL_WINDOW_DEFAULTS.notStartedMinutes,
    noProgressMinutes: row?.noProgressMinutes ?? STALL_WINDOW_DEFAULTS.noProgressMinutes,
    ownerReactionMinutes: row?.ownerReactionMinutes ?? STALL_WINDOW_DEFAULTS.ownerReactionMinutes,
    assignmentMinutes: row?.assignmentMinutes ?? STALL_WINDOW_DEFAULTS.assignmentMinutes,
    waitingMaxMinutes: row?.waitingMaxMinutes ?? STALL_WINDOW_DEFAULTS.waitingMaxMinutes,
  };
}

async function loadWindows(db: Db, appIds: string[]): Promise<Map<string, StallWindows>> {
  const rows = appIds.length
    ? await db.agentTaskStallSchedule.findMany({ where: { appId: { in: appIds } } })
    : [];
  const byApp = new Map(rows.map((r) => [r.appId, r]));
  return new Map(appIds.map((id) => [id, effectiveWindows(byApp.get(id))]));
}

// ── Inputs ────────────────────────────────────────────────────────────────

import { afterWaits, anchorNow, lockStopFence } from '../../../team/lib/stopSignals/state.js';

type Db = PrismaClient | Prisma.TransactionClient;

const TASK_SELECT = {
  id: true, appId: true, status: true, matchFailedAt: true, parentTaskId: true, blocked: true, releasedAt: true,
  ownerWorkerId: true, ownerUserId: true, assigneeWorkerId: true, assigneeUserId: true,
  startBy: true, finishBy: true, assignedAt: true, startedAt: true, createdAt: true, isProject: true,
  waitingReason: true, waitingUntil: true, waitingEndedAt: true,
} as const;
type SelectedTaskState = Prisma.AgentTaskGetPayload<{ select: typeof TASK_SELECT }>;
type OptionalState = 'blocked' | 'releasedAt' | 'finishBy' | 'matchFailedAt' | 'waitingReason' | 'waitingUntil' | 'waitingEndedAt';
type TaskState = Omit<SelectedTaskState, OptionalState> & Partial<Pick<SelectedTaskState, OptionalState>>;

/** Everything one task's rules read. */
export type StallInputs = {
  task: TaskState;
  openChildCount: number;
  /** When the last child ended (finished or cancelled), if any has. */
  lastChildEndedAt: Date | null;
  /**
   * Children that ended by finishing or being cancelled (cor:agt:050:16, #1760),
   * earliest end first, each with its OWNER's last session activity (#1831):
   * the owner-unreactive window tests the child owner's silence, never the
   * parent's assignee's. A worker owner's activity is its session activity; a
   * person owner has no session, so theirs is the latest task call they made
   * (cor:agt:050:12, #1848): the task events they caused, in this App.
   */
  endedChildren: { id: string; endedAt: Date; ownerWorkerId: string | null; ownerActivityAt: Date | null }[];
  /** The latest still-working note on the task (cor:agt:050:12). */
  lastProgressAt: Date | null;
  /** The worker assignee's last session activity; null for a person or a queued task. */
  assigneeActivityAt: Date | null;
  /**
   * When the task entered its CURRENT queue stint: the latest
   * `assignment.queued` event (#1754 — make-ready re-queues a parked task, so
   * creation is no longer the queue entry). Null when no such event exists, a
   * row seeded past the resolvers; `unassignable` then falls back to creation,
   * the pre-#1754 episode start.
   */
  queuedAt: Date | null;
  /** #2645: changing startBy creates a new not-started episode, without changing assignment/progress clocks. */
  startByEditedAt?: Date | null;
  /**
   * #2648: the latest edit that changed the finish-by time (set or cleared). While a finish-by time is set no ordinary
   * stall clock runs, so once it is cleared the ordinary windows count from this edit (cor:agt:050:14).
   */
  finishByEditedAt?: Date | null;
  /**
   * #2648 (LOCAL P2-3 at 2c7474dc): the episode start of a finish-by alarm already raised for the CURRENT finish-by
   * time, if any. The earliest stored start at or after the deadline: an edit can only set a deadline that has not
   * passed, so every alarm of an earlier finish-by episode started before it. It keeps the running episode's key
   * fixed when the task is blocked and released again after the alarm.
   */
  finishByAlarmStart?: Date | null;
  /**
   * #2022 (R68; the Proposed stop-signal exceptions to cor:agt:050:13-:17): when a `pause` or `halt` covered each
   * worker these rules read (the assignee, and each ended child's owner), from the coverage ledger. Time inside them
   * doesn't count. Absent ⇒ none.
   */
  stopIntervals?: Map<string, StopInterval[]>;
  /**
   * #3775 A (cor:agt:050:32): the end of the latest evaluator gap (platform downtime), or absent. It joins the floor of
   * the not-started, no-progress, owner-unreactive and unassignable windows, so downtime is never counted as silence.
   * Never floors finish-by.
   */
  gapEndedAt?: Date | null;
  /** #2022 (R68, Vera's receipt §5) — when stop signals were what kept this queued task unassigned. Absent ⇒ none. */
  stopHolds?: StopInterval[];
};

/** A closed or still-open span of stopped time; `end` null means it hasn't ended. */
export type StopInterval = { start: Date; end: Date | null };

/**
 * #2022 — when a rule that started at `start` has counted `windowMs` of time, not counting any of `intervals`
 * (overlapping ones once: they are merged first). Infinity-dated (a far-future Date) while an open interval holds.
 * Pure. With no intervals it is `start + windowMs`, the pre-#2022 due time.
 */
export function countedDueAt(start: Date, windowMs: number, intervals: readonly StopInterval[] = []): Date {
  const spans = intervals
    .map((i) => ({ a: i.start.getTime(), b: i.end ? i.end.getTime() : Infinity }))
    .filter((i) => i.b > start.getTime() && i.b > i.a)
    .sort((x, y) => x.a - y.a);
  let t = start.getTime();
  let remaining = windowMs;
  for (const { a, b } of spans) {
    if (b <= t) continue;
    if (a > t) {
      const gap = a - t;
      if (gap >= remaining) return new Date(t + remaining);
      remaining -= gap;
    }
    if (b === Infinity) return new Date(8.64e15);
    t = b;
  }
  return new Date(t + remaining);
}

/**
 * Load the rules' inputs for the open tasks of live, installed Apps matching
 * `where`. One query per kind of input, not per task.
 */
export async function loadStallInputs(db: Db, where: Prisma.AgentTaskWhereInput, now: Date): Promise<StallInputs[]> {
  const tasks = await db.agentTask.findMany({
    where: { AND: [where, { status: { in: OPEN_STATUSES }, app: { deletedAt: null, uninstalledAt: null } }] },
    select: TASK_SELECT,
    orderBy: { id: 'asc' },
  });
  if (tasks.length === 0) return [];
  const ids = tasks.map((t) => t.id);
  const children = await db.agentTask.findMany({
    where: { parentTaskId: { in: ids } },
    select: { id: true, parentTaskId: true, status: true, finishedAt: true, cancelledAt: true, ownerWorkerId: true, ownerUserId: true },
  });
  const workerIds = [...new Set([
    ...tasks.map((t) => t.assigneeWorkerId),
    ...children.map((c) => c.ownerWorkerId),
  ].filter((w): w is string => !!w))];
  const ownerUserIds = [...new Set(children.map((c) => c.ownerUserId).filter((u): u is string => !!u))];
  const finishByTaskIds = tasks.filter((t) => t.finishBy).map((t) => t.id);
  const [progress, queued, activity, userCalls, startByEdits, finishByEdits, finishByAlarms] = await Promise.all([
    db.agentTeamEvent.groupBy({
      by: ['taskId', 'appId'],
      where: { taskId: { in: ids }, type: 'task.progress' },
      _max: { createdAt: true },
    }),
    db.agentTeamEvent.groupBy({
      by: ['taskId', 'appId'],
      where: { taskId: { in: ids }, type: 'assignment.queued' },
      _max: { createdAt: true },
    }),
    loadWorkersActivity({ db } as unknown as Context, workerIds, now),
    // cor:agt:050:12 — "a person's activity is any task call they make". The
    // record of a call is the task event it caused (create, assign, start,
    // progress, finish, cancel, park, ready); a read leaves none (#1848), and
    // an event with no task (availability, host) is not a task call.
    ownerUserIds.length
      // #4202: the event's task must be a task of the event's App (the join), so a row naming another App's task is
      // nobody's call here. actor_worker_id null: a worker-bound call made under the person's credential carries their
      // user id too, but it is the WORKER's activity, not theirs.
      // #4271: only the loaded tasks' Apps. The answer is keyed by (appId, actorUserId) and read with the task's own
      // App, so another App's calls never counted; reading them scanned every App's events
      // (agent_team_events_person_activity_idx serves this read).
      ? db.$queryRaw<{ appId: string; actorUserId: string; at: Date }[]>(Prisma.sql`
        SELECT e.app_id AS "appId", e.actor_user_id AS "actorUserId", max(e.created_at) AS "at"
        FROM agent_team_events e
        JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
        WHERE e.app_id IN (${Prisma.join([...new Set(tasks.map((t) => t.appId))])})
          AND e.actor_user_id IN (${Prisma.join(ownerUserIds)})
          AND e.actor_worker_id IS NULL
          AND e.type LIKE 'task.%'
          AND e.type NOT IN (${Prisma.join([...PASSIVE_EVENT_TYPES])})
        GROUP BY e.app_id, e.actor_user_id`)
      : Promise.resolve([]),
    db.agentTeamEvent.groupBy({
      by: ['taskId', 'appId'],
      where: { taskId: { in: ids }, type: 'task.edited', payload: { path: ['fields'], array_contains: ['startBy'] } },
      _max: { createdAt: true },
    }),
    db.agentTeamEvent.groupBy({
      by: ['taskId', 'appId'],
      where: { taskId: { in: ids }, type: 'task.edited', payload: { path: ['fields'], array_contains: ['finishBy'] } },
      _max: { createdAt: true },
    }),
    finishByTaskIds.length
      ? db.agentTeamEvent.findMany({
        where: { taskId: { in: finishByTaskIds }, type: STALL_EVENT_TYPE['finish-by'], episodeStart: { not: null } },
        select: { taskId: true, appId: true, episodeStart: true },
      })
      : Promise.resolve([]),
  ]);
  // #4202 (cor:agt:050:01, :11, :12, :13, :15): `agent_team_events.task_id` has no foreign key, so an event can name a
  // task of another App. Such a row counts for nothing: only an event of the task's own App is read below.
  const appOf = new Map(tasks.map((t) => [t.id, t.appId]));
  const own = <T extends { taskId: string | null; appId: string }>(rows: T[]): T[] => rows.filter((r) => r.taskId !== null && appOf.get(r.taskId) === r.appId);
  const userCallAt = new Map(userCalls.map((r) => [`${r.appId}:${r.actorUserId}`, r.at]));
  const { intervals: stopIntervals, holds: stopHoldsBy } = await loadStopIntervals(db, workerIds, ids);
  const gapEndedAt = await loadLastGapEnd(db);
  const progressBy = new Map(own(progress).map((p) => [p.taskId, p._max.createdAt]));
  const queuedBy = new Map(own(queued).map((q) => [q.taskId, q._max.createdAt]));
  const editedBy = new Map(own(startByEdits).map(e => [e.taskId, e._max.createdAt]));
  const finishByEditedBy = new Map(own(finishByEdits).map(e => [e.taskId, e._max.createdAt]));
  // #4315 item 6: the finish-by alarm history is App-filtered ONCE for the whole pass, not again for every task with a finish-by time.
  const ownFinishByAlarms = own(finishByAlarms);
  const childrenBy = new Map<string, typeof children>();
  for (const c of children) {
    const list = childrenBy.get(c.parentTaskId as string) ?? [];
    list.push(c);
    childrenBy.set(c.parentTaskId as string, list);
  }
  return tasks.map((task) => {
    const kids = childrenBy.get(task.id) ?? [];
    const ends = kids.map((c) => c.finishedAt ?? c.cancelledAt).filter((d): d is Date => !!d);
    return {
      task,
      openChildCount: kids.filter((c) => OPEN_STATUSES.includes(c.status)).length,
      lastChildEndedAt: latest(...ends),
      endedChildren: kids
        .flatMap((c) => {
          const endedAt = c.status === 'finished' ? c.finishedAt : c.status === 'cancelled' ? c.cancelledAt : null;
          return endedAt
            ? [{
              id: c.id, endedAt, ownerWorkerId: c.ownerWorkerId,
              ownerActivityAt: c.ownerWorkerId
                ? activity.get(c.ownerWorkerId)?.lastActiveAt ?? null
                : c.ownerUserId ? userCallAt.get(`${task.appId}:${c.ownerUserId}`) ?? null : null,
            }]
            : [];
        })
        .sort((a, b) => a.endedAt.getTime() - b.endedAt.getTime() || a.id.localeCompare(b.id)),
      lastProgressAt: progressBy.get(task.id) ?? null,
      assigneeActivityAt: task.assigneeWorkerId ? activity.get(task.assigneeWorkerId)?.lastActiveAt ?? null : null,
      queuedAt: queuedBy.get(task.id) ?? null,
      startByEditedAt: editedBy.get(task.id) ?? null,
      finishByEditedAt: finishByEditedBy.get(task.id) ?? null,
      finishByAlarmStart: task.finishBy ? currentFinishByAlarmStart(task.id, task.finishBy, ownFinishByAlarms) : null,
      stopIntervals,
      stopHolds: stopHoldsBy.get(task.id) ?? [],
      gapEndedAt,
    };
  });
}

/** #2648 — the earliest finish-by alarm start for `taskId` at or after `finishBy` (see `finishByAlarmStart`). */
function currentFinishByAlarmStart(taskId: string, finishBy: Date, alarms: { taskId: string | null; episodeStart: Date | null }[]): Date | null {
  let best: Date | null = null;
  for (const a of alarms) {
    if (a.taskId !== taskId || !a.episodeStart || a.episodeStart.getTime() < finishBy.getTime()) continue;
    if (!best || a.episodeStart.getTime() < best.getTime()) best = a.episodeStart;
  }
  return best;
}

/**
 * #2022 — the stopped spans the rules subtract: each worker's `pause` / `halt` coverage (an interval ends at the
 * earliest of leaving the coverage, its signal's end and its signal's until, so a late expiry sweep never lengthens it;
 * `pause-dispatch` stops no stall time but the couldn't-be-assigned one, R68), and each task's stop holds.
 */
async function loadStopIntervals(db: Db, workerIds: string[], taskIds: string[]): Promise<{ intervals: Map<string, StopInterval[]>; holds: Map<string, StopInterval[]> }> {
  const intervals = new Map<string, StopInterval[]>();
  const holds = new Map<string, StopInterval[]>();
  const [cov, held] = await Promise.all([
    workerIds.length
      ? db.$queryRaw<{ workerId: string; start: Date; end: Date | null }[]>(Prisma.sql`
          SELECT c.worker_id AS "workerId", c.entered_at AS start, LEAST(c.left_at, s.ended_at, s.until) AS "end"
          FROM team_stop_coverage c JOIN team_stop_signals s ON s.id = c.signal_id
          WHERE c.worker_id IN (${Prisma.join(workerIds)}) AND s.level IN ('pause', 'halt')`)
      : Promise.resolve([]),
    taskIds.length
      ? db.agentTaskStopHold.findMany({ where: { taskId: { in: taskIds } }, select: { taskId: true, startedAt: true, endedAt: true } })
      : Promise.resolve([]),
  ]);
  for (const r of cov) intervals.set(r.workerId, [...(intervals.get(r.workerId) ?? []), { start: r.start, end: r.end }]);
  for (const h of held) holds.set(h.taskId, [...(holds.get(h.taskId) ?? []), { start: h.startedAt, end: h.endedAt }]);
  return { intervals, holds };
}

function latest(...dates: (Date | null | undefined)[]): Date | null {
  let best: Date | null = null;
  for (const d of dates) if (d && (!best || d.getTime() > best.getTime())) best = d;
  return best;
}

// ── The rules (pure) ──────────────────────────────────────────────────────

/** One alarm a task is due, keyed by its episode. */
export type StallCandidate = {
  rule: StallRule;
  taskId: string;
  appId: string;
  episodeStart: Date;
  /** When the condition has held for the window. The alarm is due at or after it. */
  dueAt: Date;
  windowMinutes: number;
  assignee: TaskParty | null;
  childTaskId?: string;
};

function assigneeOf(t: TaskState): TaskParty | null {
  if (t.assigneeWorkerId) return { workerId: t.assigneeWorkerId };
  if (t.assigneeUserId) return { userId: t.assigneeUserId };
  return null;
}

const plus = (d: Date, minutes: number): Date => new Date(d.getTime() + minutes * MINUTE);

/** #2022 — does a stopped span hold at `at` (started at or before it, not yet ended)? */
function heldAt(spans: readonly StopInterval[], at: Date): boolean {
  const t = at.getTime();
  return spans.some((i) => i.start.getTime() <= t && (i.end === null || i.end.getTime() > t));
}

/** #2022 — a worker's stopped spans, or none. */
const stopOf = (inputs: StallInputs, workerId: string | null | undefined): StopInterval[] =>
  (workerId ? inputs.stopIntervals?.get(workerId) : undefined) ?? [];

/**
 * The alarms a task's state calls for at `now`, at most one per rule. Pure:
 * every evaluation of the same inputs names the same episodes.
 *
 * `episodesRunning` (#2200, R196) asks a different question of the same rules:
 * not "is an alarm DUE now" but "does this episode's CONDITION still hold". It
 * skips the two gates in `add` (the window having passed, and a #2022 stop
 * holding the clock), because an alarm already raised stays running through
 * both. It names a superset of the default's candidates with the same
 * `episodeStart` for each; the rule bodies are not forked.
 */
export function stallCandidates(
  inputs: StallInputs,
  windows: StallWindows,
  now: Date,
  options: { episodesRunning?: boolean; keepPreGap?: boolean } = {},
): StallCandidate[] {
  const floored = candidatesFor(inputs, windows, now, options.episodesRunning === true, true);
  // #3775 A (cor:agt:050:32): "an alarm already raised keeps running, episode start unchanged". An alarm raised before a
  // gap carries the episode start the gap floor has since moved, so the questions about RAISED alarms (is its episode
  // still running / current) also name the unfloored episodes. The pass that RAISES never does: it uses the floored set only.
  if ((options.episodesRunning || options.keepPreGap) && inputs.gapEndedAt) {
    const seen = new Set(floored.map((c) => `${c.rule}|${c.episodeStart.getTime()}`));
    for (const c of candidatesFor(inputs, windows, now, options.episodesRunning === true, false)) {
      if (!seen.has(`${c.rule}|${c.episodeStart.getTime()}`)) floored.push(c);
    }
  }
  return floored;
}

function candidatesFor(inputs: StallInputs, windows: StallWindows, now: Date, running: boolean, gapFloor: boolean): StallCandidate[] {
  const { task } = inputs;
  // #2648: a blocked task RAISES nothing, but a finish-by episode is not ended by blocking (cor:agt:050:14: it ends
  // only when the task ends or its finish-by time is edited), so the running question still names it.
  if (task.blocked && !(running && task.finishBy)) return [];
  // #3775 B (cor:agt:050:14, :15 exception; Holger R5): a task assigned to a PERSON raises no stall alarm of any kind
  // (not-started, no-progress, owner-unreactive, finish-by), and so has no episode to keep running either. A worker
  // assignee wins when both are somehow set, as `assigneeOf` does. Worker-assigned and queued tasks are untouched.
  if (task.assigneeUserId && !task.assigneeWorkerId) return [];
  // #2648: clearing a finish-by time brings the ordinary windows back from the edit, so it floors them like a release.
  // #3775 A: the gap end floors the same way (the finish-by branch below never reads `floor`: a deadline is absolute).
  const gapEnd = gapFloor ? inputs.gapEndedAt : null;
  const floor = (d: Date) => latest(d, task.releasedAt, inputs.finishByEditedAt, gapEnd) as Date;
  const assignee = assigneeOf(task);
  const out: StallCandidate[] = [];
  const add = (rule: StallRule, episodeStart: Date, dueAt: Date, extra: Partial<StallCandidate> = {}, stopped: readonly StopInterval[] = []) => {
    if (!running && dueAt.getTime() > now.getTime()) return;
    // #2022: while the stop exception holds, nothing is raised and nobody up the chain is woken (the Proposed
    // amendment to cor:agt:050:13); the episode carries on afterwards from the time it had counted.
    if (!running && heldAt(stopped, now)) return;
    out.push({
      rule, taskId: task.id, appId: task.appId, episodeStart, dueAt,
      windowMinutes: windows[RULE_WINDOW[rule]], assignee, ...extra,
    });
  };

  // cor:agt:050:14 (#2648) — a task with a finish-by time is exempt from every stall window: it raises only the
  // finish-by alarm, once the deadline has passed and the task is neither finished nor cancelled (an open task; a
  // backlog task is never loaded). The episode starts when the deadline passes, or at the release if the task was
  // blocked then (LOCAL P2-3: the later of the deadline and the release). Once its alarm is raised, the stored start
  // is the key, so the episode ends only when the task ends or its finish-by time is edited, never on an assignment,
  // reassignment, start, or a later block and release. A blocked task raised nothing above. A stop signal never moves
  // the deadline: a deadline that passed under one raises when it lifts.
  if (task.finishBy) {
    const stopped = task.assigneeWorkerId ? stopOf(inputs, task.assigneeWorkerId) : assignee ? [] : (inputs.stopHolds ?? []);
    const episodeStart = inputs.finishByAlarmStart ?? (latest(task.finishBy, task.releasedAt) as Date);
    add('finish-by', episodeStart, task.finishBy, {}, stopped);
    return out;
  }

  // cor:agt:050:17 — queued: pending with no assignee. The episode starts when
  // the task entered the queue — its latest `assignment.queued` event: #1754
  // made queue entry a move (make-ready re-queues a parked task), so `createdAt`
  // would arm an aged backlog's alarm the moment it is made ready, and a second
  // stint would share the first alarm's episode key and be silenced. Rows with
  // no queue event (seeded past the resolvers) fall back to creation, the
  // pre-#1754 start.
  if (task.status === 'pending' && !assignee && !task.matchFailedAt) {
    const queuedAt = floor(inputs.queuedAt ?? task.createdAt);
    add('unassignable', queuedAt, countedDueAt(queuedAt, windows.assignmentMinutes * MINUTE, inputs.stopHolds), {}, inputs.stopHolds);
  }

  // cor:agt:050:14 — assigned and still pending. A still-working note does not
  // stop it (S3): only starting, reassigning or cancelling the task does.
  if (task.status === 'pending' && assignee && task.assignedAt) {
    const assignedAt = floor(task.assignedAt);
    const deadline = task.startBy && task.startBy.getTime() > assignedAt.getTime()
      ? task.startBy
      : plus(assignedAt, windows.notStartedMinutes);
    // #2022: a `pause` or `halt` on the assignee holds the clock, startBy's included (Vera's receipt §5).
    const stopped = stopOf(inputs, task.assigneeWorkerId);
    // A startBy edit (task.edited) opens a new episode; the deadline stays anchored at the floored assignment.
    add('not-started', latest(assignedAt, inputs.startByEditedAt) as Date, countedDueAt(assignedAt, deadline.getTime() - assignedAt.getTime(), stopped), {}, stopped);
  }

  // cor:agt:050:15 — started, not waiting on children, no assignee activity. #5915 (Holger, QBZ answer A, 2026-12-02):
  // a project, the task carrying the `isProject` marker of cor:agt:050:01 (not a task inside a project), raises NO
  // no-progress alarm, so its assignee is never marked for it (cor:agt:060:07). Only this alarm: the not-started,
  // finish-by and owner-unreactive alarms above and below still apply to a project, and its children raise their own.
  // #6207 (cor:agt:050:15, exception "A task waiting on a gate"; Holger QDS A, QEA A, QEC B): a started task whose waiting
  // mark is set and not past its end raises no no-progress alarm, so its assignee is not marked for it (cor:agt:060:07).
  // Only this alarm. A mark whose end has passed is treated as not set, without a write (a stalled evaluator cannot keep
  // one alive), and the window then counts from the moment the wait ended: that passed end, or `waitingEndedAt` (a clear,
  // or the end trigger), whichever is later.
  const wait = waitingEndedAt(task, now);
  const waiting = wait === WAITING;
  const waitEndedAt = wait === WAITING ? null : wait;
  if (task.status === 'started' && inputs.openChildCount === 0 && task.startedAt && !task.isProject && !waiting) {
    const since = latest(
      task.startedAt, task.assignedAt, inputs.lastChildEndedAt, inputs.lastProgressAt, inputs.assigneeActivityAt, task.releasedAt,
      inputs.finishByEditedAt, gapEnd, waitEndedAt,
    ) as Date;
    const stopped = stopOf(inputs, task.assigneeWorkerId);
    add('no-progress', since, countedDueAt(since, windows.noProgressMinutes * MINUTE, stopped), {}, stopped);
  }

  // cor:agt:050:16 r2 — a child finished and the child's owner, this task's
  // assignee, has not moved since. The alarm is about THIS (the parent) task.
  const first = assignee ? unreactedChild(inputs) : null;
  if (first) {
    const stopped = stopOf(inputs, first.ownerWorkerId);
    add('owner-unreactive', floor(first.endedAt), countedDueAt(floor(first.endedAt), windows.ownerReactionMinutes * MINUTE, stopped), {
      childTaskId: first.id,
    }, stopped);
  }
  return out;
}

/** #6207: the answer of {@link waitingEndedAt} for a mark still in effect. */
const WAITING = Symbol('waiting');

/**
 * #6207 (cor:agt:050:15, Holger QEC B): is the task's waiting mark in effect at `now` ({@link WAITING}), or when did its
 * latest wait end (null: it never waited)? A set mark is in effect strictly before its end time; at or after it, it has
 * ended at that time. The stored end of an earlier wait (`waitingEndedAt`, a clear or the end trigger) is the other end.
 */
export function waitingEndedAt(
  task: Pick<TaskState, 'waitingReason' | 'waitingUntil' | 'waitingEndedAt'>,
  now: Date,
): Date | null | typeof WAITING {
  if (task.waitingReason != null && task.waitingUntil) {
    if (task.waitingUntil.getTime() > now.getTime()) return WAITING;
    return latest(task.waitingUntil, task.waitingEndedAt);
  }
  return task.waitingEndedAt ?? null;
}

/**
 * cor:agt:050:16 r2 — the earliest finished child of this task that finished
 * after its assignee last moved, or null. The owner-unreactive episode starts
 * there; the roster (#1707) reads the same answer as "your move".
 */
export function unreactedChild(inputs: StallInputs): StallInputs['endedChildren'][number] | null {
  return unreactedChildren(inputs)[0] ?? null;
}

/**
 * Every ended child whose owner has not been active since it ended, earliest
 * end first. Only the CHILD OWNER's own activity counts (cor:agt:050:16,
 * #1831): the parent's reassignment, start or progress by its assignee is not
 * a reaction, so the answer does not depend on who the parent is assigned to.
 */
export function unreactedChildren(inputs: StallInputs): StallInputs['endedChildren'] {
  return inputs.endedChildren.filter((c) => !c.ownerActivityAt || c.endedAt.getTime() > c.ownerActivityAt.getTime());
}

// ── The owner chain ───────────────────────────────────────────────────────

/**
 * cor:agt:050:18 — the task's owner, then its parent's owner, up to the root
 * owner, nearest first; then, cor:agt:050:25 (#1761), whoever manages the App
 * (`appManagerUserIds`), because a root task has no parent owner to escalate to.
 * A party who appears more than once is kept at their nearest position only, so
 * escalation never wakes the same party twice.
 */
export async function ownerChain(db: Db, taskId: string): Promise<AlarmChain> {
  const rows = await db.$queryRaw<{ ownerWorkerId: string | null; ownerUserId: string | null }[]>`
    WITH RECURSIVE up AS (
      SELECT id, app_id, parent_task_id, owner_worker_id, owner_user_id, 0 AS depth
      FROM agent_tasks WHERE id = ${taskId}
      UNION ALL
      SELECT t.id, t.app_id, t.parent_task_id, t.owner_worker_id, t.owner_user_id, up.depth + 1
      FROM agent_tasks t JOIN up ON t.id = up.parent_task_id
      -- Same App only (#1720 review, Rook P3-4): T1 refuses a cross-App
      -- parent at create; this keeps another tenant's owners out of a chain
      -- even if a later move ever relinked one.
      -- #2553: the walk stops below AT0, the reserved "No project" row: its owner is a bookkeeping fallback, not a
      -- parent who owns the task.
      WHERE up.depth < 64 AND t.app_id = up.app_id AND t.handle <> 'AT0'
    )
    SELECT owner_worker_id AS "ownerWorkerId", owner_user_id AS "ownerUserId" FROM up ORDER BY depth`;
  const chain: AlarmChain = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const party: TaskParty | null = r.ownerWorkerId
      ? { workerId: r.ownerWorkerId }
      : r.ownerUserId ? { userId: r.ownerUserId } : null;
    if (!party) continue;
    const key = party.workerId ? `w:${party.workerId}` : `u:${party.userId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chain.push(party);
  }
  const app = await db.agentTask.findUnique({
    where: { id: taskId },
    select: { app: { select: { id: true, organizationId: true, ownerUserId: true } } },
  });
  if (app) {
    for (const userId of await appManagerUserIds(db, app.app)) {
      const key = `u:${userId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chain.push({ userId, via: 'manager' });
    }
  }
  return chain;
}

// ── Raising ───────────────────────────────────────────────────────────────

/** The rules whose alarm marks a worker assignee unavailable (cor:agt:060:07, Proposed; #1758 added owner-unreactive). */
const MARKS_ASSIGNEE: ReadonlySet<StallRule> = new Set(['not-started', 'no-progress', 'owner-unreactive']);

/**
 * Raise one candidate's alarm, once per episode. Re-evaluates the task under
 * a FOR SHARE lock and raises only if the same episode is still due, then
 * inserts the alarm (`ON CONFLICT DO NOTHING` on the episode key), its wake
 * rows, and — for not-started / no-progress on a worker — the stall mark.
 * Returns the alarm's id, or null when there was nothing (more) to raise.
 *
 * SERIALIZABLE (#1720 review, Diego P2). The chain names person owners by user
 * id, sealed, and `mergeUsers` refuses to merge an account named in an open
 * alarm (`refuseUsersInOpenAlarmChains`). A raise reads the chain's owner rows
 * that a merge rewrites, and the merge's guard reads the events this raise
 * inserts. Both transactions are SERIALIZABLE, so a raise racing a merge is a
 * read-write cycle that Postgres aborts on one side, and never a committed
 * alarm naming a just-merged account. A raise that loses throws a
 * serialization failure. `evaluateStalls` skips it, and the next pass raises
 * against the merged owner. So does a raise that collides with a concurrent
 * pass's insert of the same episode.
 *
 * `hooks.afterChain` is a TEST seam: it runs between reading the chain and
 * inserting the alarm, so a test can interleave a merge there.
 */
export async function raiseStallAlarm(
  db: PrismaClient,
  candidate: StallCandidate,
  now: Date,
  hooks: { afterChain?: () => Promise<void> } = {},
  /** `now`'s monotonic half (`anchorNow`), from the evaluation pass; by default taken here, beside `now`. */
  anchor: number = anchorNow(),
): Promise<string | null> {
  return db.$transaction(async (tx) => {
    // #2022: the App's stop fence, shared, so a raise and a stop signal change are ordered; the re-evaluation below
    // then reads the coverage ledger as the last signal change left it.
    await lockStopFence(tx, candidate.appId, 'shared');
    await tx.$queryRaw`SELECT id FROM agent_tasks WHERE id = ${candidate.taskId} FOR SHARE`;
    // #2022 (Xan #2166 LOCAL-1): re-decided at the moment after the waits, so a stop that began or ended while this
    // raise waited is counted as it is now.
    const decidedAt = afterWaits(now, anchor);
    const [inputs] = await loadStallInputs(tx, { id: candidate.taskId }, decidedAt);
    if (!inputs) return null;
    const windows = (await loadWindows(tx, [inputs.task.appId])).get(inputs.task.appId) as StallWindows;
    const again = stallCandidates(inputs, windows, decidedAt).find(
      (c) => c.rule === candidate.rule && c.episodeStart.getTime() === candidate.episodeStart.getTime(),
    );
    if (!again) return null;

    const chain = await ownerChain(tx, again.taskId);
    await hooks.afterChain?.();
    const subjectWorkerId = again.assignee?.workerId ?? null;
    const eventId = await appendAlarmEvent(tx, {
      appId: again.appId,
      taskId: again.taskId,
      type: STALL_EVENT_TYPE[again.rule],
      episodeStart: again.episodeStart,
      chain,
      subjectWorkerId,
      payload: {
        windowMinutes: again.windowMinutes,
        ...(again.rule === 'unassignable' ? {} : { assignee: again.assignee }),
        ...(again.childTaskId ? { childTaskId: again.childTaskId } : {}),
      },
      createdAt: now,
    });
    if (!eventId) return null;

    // cor:agt:050:19 — the nearest owner is woken now; owner i falls due i
    // windows later (Proposed), unless the alarm is acknowledged first.
    await tx.agentTeamAlarmSchedule.createMany({
      data: chain.map((_, i) => ({
        eventId,
        chainIndex: i,
        dueAt: plus(now, i * again.windowMinutes),
        wokenAt: i === 0 ? now : null,
      })),
    });

    // cor:agt:060:07 — not-started / no-progress mark the task's assignee;
    // owner-unreactive marks the FINISHED CHILD's owner (#1758), who is the
    // parent's assignee only until the parent is reassigned. A person is never
    // marked (availability is a worker's).
    let markWorkerId = subjectWorkerId;
    if (again.rule === 'owner-unreactive') {
      const child = again.childTaskId
        ? await tx.agentTask.findUnique({ where: { id: again.childTaskId }, select: { ownerWorkerId: true } })
        : null;
      markWorkerId = child?.ownerWorkerId ?? null;
    }
    if (MARKS_ASSIGNEE.has(again.rule) && markWorkerId) {
      await markStalled(tx, { workerId: markWorkerId, appId: again.appId, alarmEventId: eventId, now });
    }
    return eventId;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

/** Tasks per evaluation page: the inputs are loaded per page, not per task. */
const EVALUATION_PAGE = 500;

/**
 * One evaluation pass over every open task of every live, installed App:
 * compute the due candidates page by page, then raise each. Returns the ids of
 * the alarms this pass raised (a re-run, or a pass racing another instance,
 * raises none it already raised).
 */
export async function evaluateStalls(db: PrismaClient, now = new Date(), anchor: number = anchorNow()): Promise<string[]> {
  const raised: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page: { id: string; appId: string }[] = await db.agentTask.findMany({
      where: {
        status: { in: OPEN_STATUSES },
        app: { deletedAt: null, uninstalledAt: null },
        ...(after ? { id: { gt: after } } : {}),
      },
      select: { id: true, appId: true },
      orderBy: { id: 'asc' },
      take: EVALUATION_PAGE,
    });
    if (page.length === 0) break;
    after = page[page.length - 1].id;
    const inputs = await loadStallInputs(db, { id: { in: page.map((t) => t.id) } }, now);
    const windows = await loadWindows(db, [...new Set(page.map((t) => t.appId))]);
    const due: StallCandidate[] = [];
    for (const i of inputs) due.push(...stallCandidates(i, windows.get(i.task.appId) as StallWindows, now));
    // #4273: an episode whose alarm is already raised is the common case on every pass after the first, and
    // `raiseStallAlarm` would reload the task's inputs in its own transaction only to find the unique key
    // (app, task, type, episode start) taken. One read for the page answers it; a key raised between this read and the
    // raise is still refused by that same unique key, so the alarms are the ones raised before.
    const raisedKeys = await loadRaisedEpisodeKeys(db, due);
    for (const c of due) {
      if (raisedKeys.has(alarmEpisodeKey(c.taskId, STALL_EVENT_TYPE[c.rule], c.episodeStart))) continue;
      try {
        const id = await raiseStallAlarm(db, c, now, {}, anchor);
        if (id) raised.push(id);
      } catch (err) {
        // Lost a serialization race (a concurrent pass raised the same
        // episode, a merge rewrote an owner, a T1 move): the next pass re-evaluates.
        if (isSerializationFailure(err)) continue;
        // One task's failure never stops the pass; the next pass retries it.
        console.error(`[task-stall] raising ${c.rule} on task ${c.taskId} failed:`, err);
      }
    }
    if (page.length < EVALUATION_PAGE) break;
  }
  return raised;
}

/**
 * #4273 — the keys (`alarmEpisodeKey`) of these candidates' episodes whose alarm event already exists. Asks for exactly the
 * candidates' own (app, task, type, episode start) tuples, served by that unique key, so a task with a long alarm history
 * (every earlier episode) costs one row per candidate, never one per past episode (Diego P2 on 34689907).
 *
 * #4285 (Arianna New-3), #4344: the join predicate IS the unique key `agent_team_events_episode_app_uniq` (app_id, task_id,
 * type, episode_start) (schema.prisma `@@unique([appId, taskId, type, episodeStart])`), the same key `appendAlarmEvent`
 * (events.ts) inserts under `ON CONFLICT (app_id, task_id, type, episode_start) DO NOTHING`. A row this read finds is
 * therefore exactly a row that insert would refuse, so skipping it changes no outcome. The App is in the key since #4344
 * (Holger's ruling A): an alarm row of another App naming this task is not this App's alarm and no longer hides it. Change the three together. No resolution state lives outside
 * the key: an acknowledged or escalation-ended alarm keeps its row and so still takes the key (pinned in
 * stallPassCost4273.test.ts, the "what the skip replaces" block).
 */
async function loadRaisedEpisodeKeys(db: Db, candidates: StallCandidate[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (candidates.length === 0) return out;
  const rows = await db.$queryRaw<{ taskId: string; type: string; episodeStart: Date }[]>`
    SELECT e.task_id AS "taskId", e.type, e.episode_start AS "episodeStart"
    FROM unnest(${candidates.map((c) => c.taskId)}::text[], ${candidates.map((c) => STALL_EVENT_TYPE[c.rule])}::text[],
                ${candidates.map((c) => toNaiveUtc(c.episodeStart))}::timestamp[], ${candidates.map((c) => c.appId)}::text[]) AS p(task_id, type, start, app_id)
    JOIN agent_team_events e ON e.app_id = p.app_id AND e.task_id = p.task_id AND e.type = p.type AND e.episode_start = p.start`;
  for (const r of rows) out.add(alarmEpisodeKey(r.taskId, r.type, r.episodeStart));
  return out;
}

/** An alarm's episode key: its task, its type (the rule) and its episode start. */
export const alarmEpisodeKey = (taskId: string, type: string, episodeStart: Date): string =>
  `${taskId}|${type}|${episodeStart.getTime()}`;

/**
 * #1708 (Rook §10 P3-1 on #1720) — which of these alarms' episodes still hold
 * NOW: the same rule still fires for the task with the same episode start, by
 * the evaluator's own `stallCandidates`. `loadStallInputs` reads only open tasks
 * of live, installed Apps, so an ended task or an uninstalled App is not
 * current either. Returns the current alarms' `alarmEpisodeKey`s.
 */
export async function currentAlarmEpisodes(
  db: Db,
  alarms: { taskId: string; type: string; episodeStart: Date | null }[],
  now: Date,
): Promise<Set<string>> {
  const out = new Set<string>();
  const taskIds = [...new Set(alarms.filter((a) => a.episodeStart).map((a) => a.taskId))];
  if (taskIds.length === 0) return out;
  const inputs = await loadStallInputs(db, { id: { in: taskIds } }, now);
  const windows = await loadWindows(db, [...new Set(inputs.map((i) => i.task.appId))]);
  for (const i of inputs) {
    for (const c of stallCandidates(i, windows.get(i.task.appId) as StallWindows, now, { keepPreGap: true })) {
      out.add(alarmEpisodeKey(c.taskId, STALL_EVENT_TYPE[c.rule], c.episodeStart));
    }
  }
  return out;
}

/** The alarm types the stall rules raise, each back to nothing else: only these can be classified as ended. */
const STALL_ALARM_TYPES: ReadonlySet<string> = new Set(Object.values(STALL_EVENT_TYPE));
/** A task row that can never move again, or raises no alarms (cor:agt:050:02): its alarms' episodes are over. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['finished', 'cancelled', 'backlog']);

/**
 * #2200 (R196) — which of these alarms' OWN episodes have ended: the condition that
 * raised each no longer holds, so nothing up its chain should be woken for it.
 * Positive proof only. An alarm is ended when its task, in a live and installed App,
 *   - is in a terminal status (finished, cancelled, or parked to backlog), or
 *   - is open, was actually loaded by the evaluator's own `loadStallInputs`, and the
 *     alarm's episode key is not among `stallCandidates` in `episodesRunning` mode.
 * Anything else is NOT ended: a task that is missing or sits in an uninstalled or
 * deleted App, an open task `loadStallInputs` returned nothing for, an alarm with no
 * episode start, or a type the stall rules do not raise. A #2022 stop never ends an
 * alarm (the flagged mode ignores it). One loader serves every caller (the escalation
 * and the roster), so the two cannot disagree. Returns the ended alarms' `alarmEpisodeKey`s.
 */
export async function endedAlarmEpisodes(
  db: Db,
  alarms: { taskId: string | null; type: string; episodeStart: Date | null; appId: string }[],
  now: Date,
): Promise<Set<string>> {
  return new Set((await endedAlarmEpisodeInstants(db, alarms, now)).keys());
}

/**
 * #4298, #4300 (cor:agt:050:13): the rules whose episode can be opened by one of the rule's own ending moves written as a
 * row stamp (the episode's start) and an event later in the same transaction: not-started (an assignment or a
 * reassignment: `assignedAt` from the application clock, its event stamped after it) and no-progress (the reassignment
 * of a started task). Their ending moves are counted from the alarm's raise. Not listed:
 *  - couldn't-be-assigned: its one such move is a release, and the release trigger (task-blocker-invariants.sql) writes
 *    `released_at` and its `task.released` event at ONE instant, so the event is never after the episode's start;
 *  - owner-unreactive (starts at a child's end) and finish-by (at its deadline), which no move of their own opens.
 * A release never opens a no-progress episode: a started task cannot be blocked (chk_started_not_blocked).
 */
const RAISE_BOUNDED_ALARM_TYPES: ReadonlySet<string> = new Set([STALL_EVENT_TYPE['not-started'], STALL_EVENT_TYPE['no-progress']]);

/**
 * #3934 — {@link endedAlarmEpisodes} with the instant each episode ended, keyed the same way. The classification is
 * the one above, unchanged; the instant is the FIRST transition after the episode began that ends THIS alarm's rule
 * (cor:agt:050:14–:17): a finish-by alarm ends on a finish-by edit, a finish or a cancellation, never on an assignment;
 * a not-started alarm on a start, a reassignment, a release or a start-by edit; a no-progress alarm on the first
 * progress note, a reassignment or assignee activity; and so on. A finish or cancellation ends every rule, but a later
 * one does not move an end already reached. A task parked to backlog has no stamp: its last row change. Where the
 * record shows none, the row's last change, then `now`: never null, because the classification already says it ended.
 * Assignee activity is read from the sessions and usage events of whoever held the task while they held it, and a child's
 * end from the children's own stamps, so both are the FIRST such instant, not the latest.
 *
 * #4298, #4300: for a not-started or no-progress alarm, "after the episode began" is counted from the alarm's raise
 * (`raisedAt`, the alarm event's `created_at`) when the caller gives it. The move that OPENS an episode is written twice, as the row stamp that is the episode's start
 * (`assignedAt`, `releasedAt`) and as an event a few milliseconds later in the same transaction; counted from the start
 * alone, that event read as the first ending move: a not-started alarm ended at its own task's assignment, and a
 * no-progress one at the reassignment of a started task (`task.reassigned`) that opened it. A raise re-evaluates the rule
 * under the task's lock ({@link raiseStallAlarm}), so every move up to it left the episode running and none of them is
 * its end: an end never precedes its alarm. Without `raisedAt` (a caller that reads only which episodes ended,
 * {@link endedAlarmEpisodes}), and for every other rule, the count is from the episode's start, as before.
 */
export async function endedAlarmEpisodeInstants(
  db: Db,
  alarms: { taskId: string | null; type: string; episodeStart: Date | null; raisedAt?: Date | null; appId: string }[],
  now: Date,
): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  const subject = alarms.filter((a): a is { taskId: string; type: string; episodeStart: Date; raisedAt?: Date | null; appId: string } =>
    !!a.taskId && !!a.episodeStart && STALL_ALARM_TYPES.has(a.type));
  /**
   * #4298, #4300: the instant an ending move must come AFTER (exclusive). For an alarm of a rule an opening move can end
   * ({@link RAISE_BOUNDED_ALARM_TYPES}) whose raise is later than its episode's start, one millisecond before the raise,
   * so a move stamped at the very instant of the raise still counts (these columns hold milliseconds: "after raise - 1
   * ms" is "at or after the raise"), and never before the start, which stays exclusive. For the other rules the episode's
   * start, unchanged.
   */
  const fromOf = (a: { type: string; episodeStart: Date; raisedAt?: Date | null }): Date =>
    RAISE_BOUNDED_ALARM_TYPES.has(a.type) && a.raisedAt && a.raisedAt.getTime() > a.episodeStart.getTime()
      ? new Date(a.raisedAt.getTime() - 1) : a.episodeStart;
  const taskIds = [...new Set(subject.map((a) => a.taskId))];
  if (taskIds.length === 0) return out;
  const tasks = await db.agentTask.findMany({
    where: { id: { in: taskIds }, app: { deletedAt: null, uninstalledAt: null } },
    select: { id: true, appId: true, status: true, finishedAt: true, cancelledAt: true, updatedAt: true, startedAt: true, assignedAt: true, releasedAt: true, assigneeWorkerId: true },
  });
  const rowOf = new Map(tasks.map((t) => [t.id, t]));
  const openIds = tasks.filter((t) => OPEN_STATUSES.includes(t.status)).map((t) => t.id);
  const inputs = openIds.length ? await loadStallInputs(db, { id: { in: openIds } }, now) : [];
  const windows = await loadWindows(db, [...new Set(inputs.map((i) => i.task.appId))]);
  const inputsOf = new Map(inputs.map((i) => [i.task.id, i]));
  const running = new Set<string>();
  for (const i of inputs) {
    for (const c of stallCandidates(i, windows.get(i.task.appId) as StallWindows, now, { episodesRunning: true })) {
      running.add(alarmEpisodeKey(c.taskId, STALL_EVENT_TYPE[c.rule], c.episodeStart));
    }
  }
  // Which of the alarms ended (the classification above), before any history is read.
  const endedSubject = subject.filter((a) => {
    const row = rowOf.get(a.taskId);
    if (row === undefined) return false; // unknown: not found among live, installed Apps' tasks
    // #4202: an alarm of one App naming a task of another is judged from nothing of that task (cor:agt:050:01, :19).
    if (a.appId !== row.appId) return false;
    const i = inputsOf.get(a.taskId);
    return TERMINAL_STATUSES.has(row.status) || !!(i && !running.has(alarmEpisodeKey(a.taskId, a.type, a.episodeStart)));
  });
  if (endedSubject.length === 0) return out;
  // The FIRST transition after each ended episode began that could end its rule, from the task's own events, in ONE
  // statement bounded by the ended alarms (never a scan of the task's history): a task's latest-note, latest-assignment
  // or latest-edit fields answer a different question. The shapes are the write path's (events.ts): `task.edited`
  // carries `payload.fields` (the changed field names), assignment is `task.assigned`, `task.reassigned` or
  // `assignment.matched`, a release is `task.released`, a note is `task.progress`.
  const pairs = [...new Map(endedSubject.map((a) => [`${a.taskId}|${fromOf(a).getTime()}`, { taskId: a.taskId, from: fromOf(a) }])).values()];
  const firsts = await db.$queryRaw<{ taskId: string; start: Date; note: Date | null; startByEdit: Date | null; finishByEdit: Date | null; assigned: Date | null; released: Date | null; handedBack: Date | null; started: Date | null; waitingSet: Date | null }[]>`
    SELECT p.task_id AS "taskId", p.start AS "start",
      min(e.created_at) FILTER (WHERE e.type = 'task.progress') AS "note",
      min(e.created_at) FILTER (WHERE e.type = 'task.edited' AND jsonb_exists(e.payload -> 'fields', 'startBy')) AS "startByEdit",
      min(e.created_at) FILTER (WHERE e.type = 'task.edited' AND jsonb_exists(e.payload -> 'fields', 'finishBy')) AS "finishByEdit",
      min(e.created_at) FILTER (WHERE e.type IN ('task.assigned', 'task.reassigned', 'assignment.matched')) AS "assigned",
      min(e.created_at) FILTER (WHERE e.type = 'task.released') AS "released",
      min(e.created_at) FILTER (WHERE e.type = 'task.handed-back') AS "handedBack",
      min(e.created_at) FILTER (WHERE e.type = 'task.started') AS "started",
      min(e.created_at) FILTER (WHERE e.type = 'task.waiting.set') AS "waitingSet"
    FROM unnest(${pairs.map((a) => a.taskId)}::text[], ${pairs.map((a) => toNaiveUtc(a.from))}::timestamp[]) AS p(task_id, start)
    JOIN agent_tasks pt ON pt.id = p.task_id
    JOIN agent_team_events e ON e.task_id = p.task_id AND e.app_id = pt.app_id AND e.created_at > p.start
      AND e.type IN ('task.progress', 'task.edited', 'task.assigned', 'task.reassigned', 'assignment.matched', 'task.released', 'task.handed-back', 'task.started', 'task.waiting.set')
    GROUP BY p.task_id, p.start`;
  const firstOf = new Map(firsts.map((f) => [`${f.taskId}|${new Date(f.start).getTime()}`, f]));
  // The first child to end after each episode began (a finish or a cancellation), from the children's own stamps.
  const childEnds = await db.$queryRaw<{ taskId: string; start: Date; at: Date }[]>`
    SELECT p.task_id AS "taskId", p.start AS "start", min(COALESCE(c.finished_at, c.cancelled_at)) AS "at"
    FROM unnest(${pairs.map((a) => a.taskId)}::text[], ${pairs.map((a) => toNaiveUtc(a.from))}::timestamp[]) AS p(task_id, start)
    JOIN agent_tasks c ON c.parent_task_id = p.task_id AND COALESCE(c.finished_at, c.cancelled_at) > p.start
    GROUP BY p.task_id, p.start`;
  const childEndOf = new Map(childEnds.map((c) => [`${c.taskId}|${new Date(c.start).getTime()}`, c.at]));
  // The first activity of whoever held the task, while they held it. Holding is read from the task's own assignment
  // events as disjoint STINTS (enter, exit): an assignment or a reassignment opens the new assignee's stint at the event,
  // a reassignment closes the previous assignee's at the same instant, and the current assignee's runs to now. A stint
  // whose start the record does not hold (a task seeded past the resolvers, or one assigned before the events) opens at
  // the row's own assignment stamp, or the episode's start. Each stint is clamped to the episode (#4298: from the alarm's
  // raise, where given): activity before the assignee held the task, or before that instant, never counts. Activity is the session's start, its heartbeat
  // (not an auto-expiry's maintenance write), an attributed usage event, as the roster counts it, and a kept chat
  // delivery instant (#5663, activityMarks.ts), never after the session ended. A latest-only value cannot say when it
  // FIRST happened; the other three can.
  const assignments = (await db.agentTeamEvent.findMany({
    where: { taskId: { in: [...new Set(pairs.map((a) => a.taskId))] }, type: { in: [...ASSIGNED_EVENT_TYPES, ...ASSIGNEE_CLEARED_EVENT_TYPES] } },
    select: { taskId: true, appId: true, type: true, createdAt: true, payload: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })).filter((e) => e.taskId !== null && rowOf.get(e.taskId)?.appId === e.appId); // #4202: the task's own App's events only
  type Window = { k: string; worker: string; lo: Date; hi: string };
  const FOREVER = '9999-12-31T00:00:00.000';
  const workerOf = (party: unknown): string | null => (party as { workerId?: string } | null)?.workerId ?? null;
  const windows2: Window[] = [];
  for (const a of pairs) {
    const k = `${a.taskId}|${a.from.getTime()}`;
    const row = rowOf.get(a.taskId);
    const open = new Map<string, Date | null>(); // worker -> the instant their current stint opened (null: not in the record)
    const stints: { worker: string; enter: Date | null; exit: Date | null }[] = [];
    for (const e of assignments) {
      if (e.taskId !== a.taskId) continue;
      const pl = e.payload as { assignee?: unknown; from?: unknown; to?: unknown } | null;
      if ((ASSIGNEE_CLEARED_EVENT_TYPES as readonly string[]).includes(e.type)) {
        // A hand-back to the queue clears the assignee (cor:agt:050:02): every open stint ends here, and a later assignment opens a new
        // one, so activity in the gap is nobody's. (A release of the last blocker is not this: the holder still holds the task.)
        for (const [worker, enter] of open) stints.push({ worker, enter, exit: e.createdAt });
        open.clear();
      } else if (e.type === 'task.reassigned') {
        const from = workerOf(pl?.from);
        if (from) { stints.push({ worker: from, enter: open.get(from) ?? null, exit: e.createdAt }); open.delete(from); }
        const to = workerOf(pl?.to);
        if (to && !open.has(to)) open.set(to, e.createdAt);
      } else {
        // A repeated open for a worker who already holds the task keeps the EARLIER start: the stint did not restart.
        const to = workerOf(pl?.assignee);
        if (to && !open.has(to)) open.set(to, e.createdAt);
      }
    }
    if (row?.assigneeWorkerId) stints.push({ worker: row.assigneeWorkerId, enter: open.get(row.assigneeWorkerId) ?? row.assignedAt ?? null, exit: null });
    for (const st of stints) {
      const lo = st.enter && st.enter.getTime() > a.from.getTime() ? st.enter : a.from;
      if (st.exit && st.exit.getTime() <= lo.getTime()) continue; // closed before it could count
      windows2.push({ k, worker: st.worker, lo, hi: st.exit ? toNaiveUtc(st.exit) : FOREVER });
    }
  }
  const activity = windows2.length
    ? await db.$queryRaw<{ k: string; t: Date }[]>`
        SELECT p.k AS "k", min(x.t) AS "t"
        FROM unnest(${windows2.map((w) => w.k)}::text[], ${windows2.map((w) => w.worker)}::text[],
                    ${windows2.map((w) => toNaiveUtc(w.lo))}::timestamp[], ${windows2.map((w) => w.hi)}::timestamp[]) AS p(k, worker_id, lo, hi)
        -- #4271: only a session that can hold an instant in (lo, hi] (an ended one's instants are at or before its
        -- end, so it must end after lo), and only its usage events inside the window (usage_events_session_activity_idx
        -- is (session_id, created_at)). Both are the outer WHERE applied early, so the answer is unchanged; reading
        -- every event of every session made the roster grow with the App's history.
        JOIN sessions s ON s.worker_id = p.worker_id AND s.deleted_at IS NULL
          AND (s.ended_at IS NULL OR s.ended_at > p.lo)
        CROSS JOIN LATERAL (
          SELECT s.started_at AS t
          UNION ALL SELECT s.updated_at WHERE s.auto_expired_at IS NULL
          -- #5663: the delivery instants kept because the heartbeat above holds only the latest one and an auto-expired
          -- session's is not read (session_activity_marks; the primary key serves the probe).
          UNION ALL SELECT (SELECT m.delivered_at FROM session_activity_marks m WHERE m.session_id = s.id
            AND m.delivered_at > p.lo AND m.delivered_at <= p.hi AND (s.ended_at IS NULL OR m.delivered_at <= s.ended_at)
            ORDER BY m.delivered_at LIMIT 1)
          -- #4492: only the EARLIEST qualifying event can be the answer, so one index probe per (window, session)
          -- (usage_events_session_activity_idx), not every event of the window: a current holder's window runs to
          -- FOREVER, and on a long, dense session the range scan read its whole history per window (30 s for 300
          -- windows on the harness). The session's end bounds the probe too: an event past it is not activity, and
          -- if the earliest in-window event is past it, so is every later one. A session with none yields NULL,
          -- which the outer x.t test drops, as an absent row was.
          UNION ALL SELECT (SELECT e.created_at FROM usage_events e WHERE e.session_id = s.id AND e.counts_as_activity
            AND e.created_at > p.lo AND e.created_at <= p.hi AND (s.ended_at IS NULL OR e.created_at <= s.ended_at)
            ORDER BY e.created_at LIMIT 1)
        ) x
        WHERE x.t > p.lo AND x.t <= p.hi AND (s.ended_at IS NULL OR x.t <= s.ended_at)
        GROUP BY p.k`
    : [];
  const activityOf = new Map(activity.map((r) => [r.k, r.t]));
  for (const a of endedSubject) {
    const row = rowOf.get(a.taskId) as NonNullable<ReturnType<typeof rowOf.get>>;
    const key = alarmEpisodeKey(a.taskId, a.type, a.episodeStart);
    const i = inputsOf.get(a.taskId);
    const from = fromOf(a);
    const pairKey = `${a.taskId}|${from.getTime()}`;
    const f = firstOf.get(pairKey);
    // The windowed reads only: a latest-only value would count activity from before the assignee held the task.
    const firstActivity = activityOf.get(pairKey);
    const firstChildEnd = childEndOf.get(pairKey);
    // The first transition that ends THIS rule's episode (cor:agt:050:14–:17), never a move another rule would count:
    // assignment is not what ends a finish-by alarm, and a start is not what ends a no-progress one. A finish or a
    // cancellation ends every rule. Where no event of a kind exists (a row seeded past the resolvers), the row's own
    // stamp stands in; assignee and child activity have no event to read, so their latest known value bounds the end
    // from above. A task parked to backlog has no stamp of its own: its last row change.
    const assigned = f?.assigned ?? row.assignedAt;
    const released = f?.released ?? row.releasedAt;
    const byRule: Record<string, (Date | null | undefined)[]> = {
      // The FIRST start from the events: a hand-back clears the row's startedAt, so the row alone would lose an earlier start.
      'stall.not-started': [f?.started ?? row.startedAt, assigned, released, f?.startByEdit, f?.finishByEdit],
      // A hand-back leaves `started`, which ends every ordinary stall episode of the task (cor:agt:050:13); a finish-by one is kept.
      // #6207: a waiting mark set on the task ends its no-progress episode (cor:agt:050:15, "A task waiting on a gate").
      'stall.no-progress': [assigned, released, f?.note, f?.finishByEdit, firstChildEnd, f?.handedBack, f?.waitingSet],
      'assignment.unassignable': [assigned, released, f?.finishByEdit],
      'stall.owner-unreactive': [assigned, f?.handedBack],
      'stall.finish-by': [f?.finishByEdit],
    };
    // #5757: the holder's first activity ends exactly the types the mark writer keeps a delivery for (one shared list).
    const endsOnFirstActivity = (ACTIVITY_ENDED_ALARM_TYPES as readonly string[]).includes(a.type);
    const moves = [...(byRule[a.type] ?? []), ...(endsOnFirstActivity ? [firstActivity] : []), row.finishedAt, row.cancelledAt]
      .filter((d): d is Date => !!d && d.getTime() > from.getTime());
    out.set(key, moves.length ? new Date(Math.min(...moves.map((d) => d.getTime()))) : row.updatedAt && row.updatedAt.getTime() > from.getTime() ? row.updatedAt : now);
  }
  return out;
}

/**
 * #3934 (cor:agt:050:20, V77) — the instant each of these alarms' OWN episode ended, by event id: the one answer the
 * wake schedule and the event reads share, for every kind of alarm.
 *   - a task alarm: {@link endedAlarmEpisodeInstants};
 *   - a dark-worker, lead-cadence or relaunch-stuck alarm (task-less): the `ended_at` of its own episode row (#2755, #2763, #5704);
 *   - any other alarm (a post-limit alarm, #2014): no episode condition, so never.
 * An alarm absent from the map has not had its episode end. Acknowledgement is not here: it is the reader's to
 * combine, and the wake pass has already excluded acknowledged alarms. Writers: {@link recordEndedEscalations} and {@link freezeEndedEscalation}.
 */
export async function alarmEpisodeEnds(
  db: Db,
  alarms: { id: string; taskId: string | null; type: string; episodeStart: Date | null; /** #4298: the alarm event's `created_at`. */ raisedAt: Date | null; appId: string }[],
  now: Date,
): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  const byKey = await endedAlarmEpisodeInstants(db, alarms, now);
  for (const a of alarms) {
    if (!a.taskId || !a.episodeStart) continue;
    const at = byKey.get(alarmEpisodeKey(a.taskId, a.type, a.episodeStart));
    if (at) out.set(a.id, at);
  }
  // #2755: a dark-worker alarm is task-less; its episode ended when `dark_worker_episodes` says so. (#2014: a post-limit
  // alarm has no such condition: it escalates until acknowledged, and its episode only de-duplicates it.)
  const darkIds = alarms.filter((a) => a.type === 'alarm.dark-worker').map((a) => a.id);
  if (darkIds.length) {
    const over = await db.darkWorkerEpisode.findMany({ where: { eventId: { in: darkIds }, endedAt: { not: null } }, select: { eventId: true, endedAt: true } });
    for (const e of over) out.set(e.eventId, e.endedAt as Date);
  }
  // #2763: the same for a lead-cadence alarm, whose episode ends at the lead's next counted assignment. Alarms raised
  // before #4375 carry the legacy type and have the same episode table (#4375: read both).
  const cadenceIds = alarms.filter((a) => (LEAD_CADENCE_EVENT_TYPES as readonly string[]).includes(a.type)).map((a) => a.id);
  if (cadenceIds.length) {
    const over = await db.leadCadenceEpisode.findMany({ where: { eventId: { in: cadenceIds }, endedAt: { not: null } }, select: { eventId: true, endedAt: true } });
    for (const e of over) out.set(e.eventId, e.endedAt as Date);
  }
  // #4531: a team.dark alarm's episode ends when `team_dark_episodes` says so (a team.recovered, or its App gone).
  const teamDarkIds = alarms.filter((a) => a.type === 'team.dark').map((a) => a.id);
  if (teamDarkIds.length) {
    const over = await db.teamDarkEpisode.findMany({ where: { eventId: { in: teamDarkIds }, endedAt: { not: null } }, select: { eventId: true, endedAt: true } });
    for (const e of over) out.set(e.eventId, e.endedAt as Date);
  }
  // #5704: a relaunch-stuck alarm's episode ends when `relaunch_stuck_episodes` says so (cor:agt:050:20, V77).
  const relaunchIds = alarms.filter((a) => a.type === RELAUNCH_STUCK_EVENT_TYPE).map((a) => a.id);
  if (relaunchIds.length) {
    const over = await db.relaunchStuckEpisode.findMany({ where: { eventId: { in: relaunchIds }, endedAt: { not: null } }, select: { eventId: true, endedAt: true } });
    for (const e of over) out.set(e.eventId as string, e.endedAt as Date);
  }
  // #5735: a host-delivery alarm's episode ends at the host's next accepted acknowledgement (or with its App or host).
  const deliveryIds = alarms.filter((a) => a.type === 'alarm.host-delivery').map((a) => a.id);
  if (deliveryIds.length) {
    const over = await db.hostDeliveryEpisode.findMany({ where: { eventId: { in: deliveryIds }, endedAt: { not: null } }, select: { eventId: true, endedAt: true } });
    for (const e of over) out.set(e.eventId, e.endedAt as Date);
  }
  // #4233: a stale-sweep alarm's episode ends when the host records its next run (or the App's sweep mode goes OFF).
  const sweepIds = alarms.filter((a) => a.type === 'alarm.stale-sweep').map((a) => a.id);
  if (sweepIds.length) {
    const over = await db.hostSweepEpisode.findMany({ where: { eventId: { in: sweepIds }, endedAt: { not: null } }, select: { eventId: true, endedAt: true } });
    for (const e of over) out.set(e.eventId, e.endedAt as Date);
  }
  return out;
}

/**
 * #3934 (cor:agt:050:20, V77; gate disposition on hadron-server#3939) — record, once, the end of each alarm's escalation.
 * A read never works an end out: it takes the recorded one (`alarm_escalation_ends`) and the acknowledgement. This pass
 * is the writer: for every unacknowledged alarm with no record it asks the shared answer ({@link alarmEpisodeEnds}) and
 * writes the end it gives, the earliest the available history supports, for any kind of alarm. An alarm still in effect
 * is simply asked again next pass. The row is written once (`ON CONFLICT DO NOTHING`, and a trigger refuses any
 * UPDATE), so concurrent passes and instances write it at most once and it never moves. Pages through the whole set by
 * id, in small batches, so no pass holds a long statement.
 */
export async function recordEndedEscalations(db: Db, now: Date): Promise<number> {
  let recorded = 0;
  let after = '';
  for (;;) {
    const batch = await db.agentTeamEvent.findMany({
      // Only alarms whose episode can end, in Apps that are live: a post-limit alarm ends only on acknowledgement, and an
      // alarm of a deleted or uninstalled App is never judged (the shared answer treats it as unknown), so neither is
      // re-asked every pass for ever.
      where: {
        severity: 'alarm', acknowledgedAt: null, escalationEnd: { is: null }, id: { gt: after },
        type: { in: [...STALL_ALARM_TYPES, 'alarm.dark-worker', ...LEAD_CADENCE_EVENT_TYPES, 'alarm.stale-sweep', RELAUNCH_STUCK_EVENT_TYPE, 'alarm.host-delivery'] },
        app: { deletedAt: null, uninstalledAt: null },
      },
      select: { id: true, appId: true, taskId: true, type: true, episodeStart: true, createdAt: true },
      orderBy: { id: 'asc' },
      take: ESCALATION_RECORD_BATCH,
    });
    if (batch.length === 0) break;
    after = batch[batch.length - 1].id;
    const ends = await alarmEpisodeEnds(db, batch.map(({ createdAt, ...a }) => ({ ...a, raisedAt: createdAt })), now);
    if (ends.size) {
      const r = await db.alarmEscalationEnd.createMany({
        data: [...ends].map(([eventId, endedAt]) => ({ eventId, endedAt })),
        skipDuplicates: true,
      });
      recorded += r.count;
    }
    if (batch.length < ESCALATION_RECORD_BATCH) break;
  }
  return recorded;
}
const ESCALATION_RECORD_BATCH = 200;

/**
 * #3934 — an acknowledgement freezes an episode that had already ended but was not yet recorded: inside the
 * acknowledging transaction, before the acknowledgement is written, the end is recorded, so the field then reads the
 * earlier of the two and the recorded end is the one the pass would have written. An episode still running records
 * nothing (the acknowledgement is its end).
 */
export async function freezeEndedEscalation(
  db: Db,
  alarm: { id: string; taskId: string | null; type: string; episodeStart: Date | null; raisedAt: Date | null; appId: string },
  now: Date,
): Promise<void> {
  const ends = await alarmEpisodeEnds(db, [alarm], now);
  const endedAt = ends.get(alarm.id);
  if (endedAt) await db.alarmEscalationEnd.createMany({ data: [{ eventId: alarm.id, endedAt }], skipDuplicates: true });
}

// ── Escalation ────────────────────────────────────────────────────────────

/**
 * cor:agt:050:19 / :20 — wake every owner whose wake has fallen due on an
 * alarm that is still unacknowledged. Returns how many it woke.
 *
 * #2200 (R196): an alarm whose own episode has ended is closed instead
 * (`ended_at` on all its unwoken rows) and wakes nobody; see `endedAlarmEpisodes`.
 *
 * The due rows are locked FOR NO KEY UPDATE (SKIP LOCKED, so a concurrent
 * pass takes the others), and their alarm FOR SHARE. `acknowledgeAlarm` holds
 * the alarm FOR UPDATE, so the two serialize: an acknowledgement that commits
 * first makes the alarm's row fail the re-checked `acknowledged_at IS NULL`,
 * and no owner above is woken after it (050:20 S1).
 */
export async function wakeDueOwners(db: PrismaClient, now = new Date()): Promise<number> {
  return db.$transaction(async (tx) => {
    const due = await tx.$queryRaw<{ eventId: string; chainIndex: number; appId: string; taskId: string | null; type: string; episodeStart: Date | null; raisedAt: Date }[]>`
      SELECT /* wake-due-owners */ w.event_id AS "eventId", w.chain_index AS "chainIndex", e.app_id AS "appId",
             e.task_id AS "taskId", e.type, e.episode_start AS "episodeStart", e.created_at AS "raisedAt"
      FROM agent_team_alarm_schedule w
      JOIN agent_team_events e ON e.id = w.event_id
      WHERE w.woken_at IS NULL
        AND w.ended_at IS NULL
        AND w.due_at <= ${toNaiveUtc(now)}::timestamp
        AND e.acknowledged_at IS NULL
        -- #5735 (R7): a held dark-worker alarm wakes nobody until it is released, which restarts its chain. An episode
        -- that ended while held falls through, so its rows are closed below.
        AND NOT (e.type = 'alarm.dark-worker' AND EXISTS (
          SELECT 1 FROM dark_worker_episodes d WHERE d.event_id = e.id AND d.ended_at IS NULL
            AND (d.held_at IS NOT NULL OR ${heldWorkerSql(Prisma.sql`d.app_id`, Prisma.sql`d.worker_id`)})))
        -- #4202: an alarm of one App naming a task of another wakes nobody and is never stamped (cor:agt:050:01, :19).
        AND NOT EXISTS (SELECT 1 FROM agent_tasks ft WHERE ft.id = e.task_id AND ft.app_id <> e.app_id)
      ORDER BY w.due_at, w.event_id, w.chain_index
      LIMIT 500
      FOR NO KEY UPDATE OF w SKIP LOCKED
      FOR SHARE OF e`;
    if (due.length === 0) return 0;
    // #2200: the batch's tasks, shared and in id order (the lock `raiseStallAlarm` takes, so no deadlock), BEFORE the
    // episodes are read: a cancel, start or reassignment holds its task exclusively, so it committed before this read
    // or waits until the batch is stamped. No stray stamp lands after a committed move.
    const taskIds = [...new Set(due.map((d) => d.taskId).filter((t): t is string => !!t))].sort();
    if (taskIds.length) await tx.$queryRaw`SELECT id FROM agent_tasks WHERE id IN (${Prisma.join(taskIds)}) ORDER BY id FOR SHARE`;
    // #3934: the one answer the event reads share (`alarmEpisodeEnds`), for every kind of alarm: a task alarm by its
    // task's record (#2200), a dark-worker (#2755) or lead-cadence (#2763) alarm by its own episode row.
    const endedEvents = new Set((await alarmEpisodeEnds(tx, due.map((d) => ({ id: d.eventId, appId: d.appId, taskId: d.taskId, type: d.type, episodeStart: d.episodeStart, raisedAt: d.raisedAt })), now)).keys());
    if (endedEvents.size) {
      // The alarm's own episode is over: close EVERY row of it still unwoken (not only the due ones), so no later
      // owner up the chain is woken for a condition that is gone. Nothing else is written: the alarm, its chain and
      // the rows already woken stay as they were. The rows are taken SKIP LOCKED, never waited for: a row another
      // pass holds is that pass's to stamp, and waiting on it while it waits on ours is a lock cycle (two passes
      // owning different rows of one ended alarm).
      const rows = await tx.$queryRaw<{ eventId: string; chainIndex: number }[]>`
        SELECT event_id AS "eventId", chain_index AS "chainIndex"
        FROM agent_team_alarm_schedule
        WHERE event_id IN (${Prisma.join([...endedEvents])})
          AND woken_at IS NULL AND ended_at IS NULL
        ORDER BY event_id, chain_index
        FOR NO KEY UPDATE SKIP LOCKED`;
      for (const r of rows) {
        await tx.agentTeamAlarmSchedule.updateMany({
          where: { eventId: r.eventId, chainIndex: r.chainIndex, wokenAt: null, endedAt: null },
          data: { endedAt: now },
        });
      }
    }
    let woken = 0;
    for (const d of due) {
      if (endedEvents.has(d.eventId)) continue;
      const n = await tx.agentTeamAlarmSchedule.updateMany({
        where: { eventId: d.eventId, chainIndex: d.chainIndex, wokenAt: null, endedAt: null },
        data: { wokenAt: now },
      });
      woken += n.count;
    }
    return woken;
  });
}
