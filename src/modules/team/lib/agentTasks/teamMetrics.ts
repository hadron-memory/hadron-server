/**
 * #4447 (S1 of #3781): the team metrics, computed here and only shown by the clients
 * (hrn:node:hadronmemory.com:specs:cor:agt:150 and its Definitions :01-:05, Proposed). Every count carries the ids behind it.
 *
 * Aggregated in SQL with a FIXED number of statements: nothing here loops over a worker or a task, so the read costs the
 * same for 4 workers and for 400. Each count is exact (`total`); its `ids` are cut at {@link METRICS_IDS_CAP} and
 * `truncated` says so (cor:api:120:04), so a short list never reads as the whole one.
 *
 * Reports 1-3 are snapshots at read time and take no window; only report 4 reads `[since, until)`.
 *
 * Orderings (#4850), so a cut list is always the same prefix: every `ids` list is by creation (`created_at`, then `id`);
 * report 1's owners by task count descending, then owner worker id, then owner user id (NULLs last); an owner's projects by
 * task count descending, then project handle; report 2's projects by creation (`created_at`, then `id`). A task's `handle`
 * is NOT NULL in the database (prisma/agent-task-number-invariants.sql), so every project handle is a string.
 *
 * #4997 (hrn:node:hadronmemory.com:specs:cor:agt:150 A project, R2 and R4): a project is a task that carries the project
 * marker (`is_project`), at any depth; being top-level makes a task nothing. Every task is placed once, under its NEAREST
 * marked proper ancestor ({@link nearestProjectSql}), or in the visible "No project" bucket (AT0) when it has none.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { ASSIGNMENT_EVENT_TYPES, PASSIVE_EVENT_TYPES, TASK_EVENT_TYPES } from '../../../proj/lib/agentTasks/events.js';
import { loadTeamRoster } from '../../../proj/lib/agentTasks/roster.js';
import { alarmEpisodeKey, endedAlarmEpisodes } from '../../../proj/lib/agentTasks/stall.js';

type Db = PrismaClient | Prisma.TransactionClient;

import { METRICS_DEFAULT_WINDOW_MS, METRICS_GROUP_CAP, METRICS_IDS_CAP, METRICS_MAX_WINDOW_DAYS, METRICS_MAX_WINDOW_MS } from './teamMetricsCaps.js';
/** Operational dials (Holger, 2026-11-18, R2: A), in one import-free module so the SDL states the same numbers (#4850). */
export { METRICS_DEFAULT_WINDOW_MS, METRICS_GROUP_CAP, METRICS_IDS_CAP, METRICS_MAX_WINDOW_MS } from './teamMetricsCaps.js';

/** An id with its name; `name` is null until {@link attachMetricNames} reads one, and stays null when none is readable (#4992). */
export type MetricsNamedId = { id: string; name: string | null };
export type MetricsCount = { total: number; ids: string[]; truncated: boolean; named: MetricsNamedId[] };
/** `named` starts with every name null, so a count that is never named leaks nothing: a name is only ever ADDED by {@link attachMetricNames}. */
const count = (total: number, ids: string[] | null): MetricsCount => {
  const kept = (ids ?? []).slice(0, METRICS_IDS_CAP);
  return { total, ids: kept, truncated: total > kept.length, named: kept.map((id) => ({ id, name: null })) };
};

export class MetricsWindowError extends Error {}

/**
 * The report-4 window (R1, R2). An omitted `until` is now, an omitted `since` is `until` minus 7 days. Refused, before any
 * read: an unparseable bound, `since` after `until`, a window over 31 days. `since` is included, `until` is not.
 */
export function resolveMetricsWindow(since: unknown, until: unknown, now: Date): { since: Date; until: Date } {
  const parse = (v: unknown, name: string): Date | null => {
    if (v == null) return null;
    const d = v instanceof Date ? v : new Date(String(v));
    if (Number.isNaN(d.getTime())) throw new MetricsWindowError(`${name} is not a valid timestamp.`);
    return d;
  };
  const end = parse(until, 'until') ?? now;
  const start = parse(since, 'since') ?? new Date(end.getTime() - METRICS_DEFAULT_WINDOW_MS);
  if (start.getTime() > end.getTime()) throw new MetricsWindowError('since must not be after until.');
  if (end.getTime() - start.getTime() > METRICS_MAX_WINDOW_MS) throw new MetricsWindowError(`The window must not be longer than ${METRICS_MAX_WINDOW_DAYS} days.`);
  return { since: start, until: end };
}

export type MetricsProjectRef = { handle: string; taskId: string | null; title: string | null; noProject: boolean };
export type MetricsOwnerGroup = {
  workerId: string | null; userId: string | null; tasks: MetricsCount;
  byProject: { project: MetricsProjectRef; tasks: MetricsCount }[]; projectsTruncated: boolean;
};
export type MetricsStartedOwned = { all: MetricsCount; byOwner: MetricsOwnerGroup[]; ownersTruncated: boolean };
/**
 * #6313: a task named in a blocker entry. `name` (the title) is null until {@link attachMetricNames} reads one; the assignee
 * is carried as ids for the resolver to project to the sanitized party view.
 */
export type MetricsTaskRef = { id: string; handle: string; name: string | null; assigneeWorkerId: string | null; assigneeUserId: string | null };
/** #6313: one (blocked member task, open blocker) pair. */
export type MetricsBlockerEntry = { blocked: MetricsTaskRef; blocker: MetricsTaskRef };
/** #6313: the pairs, newest blocker first, cut at {@link METRICS_IDS_CAP}; `total` counts pairs, not tasks. */
export type MetricsBlockers = { total: number; truncated: boolean; entries: MetricsBlockerEntry[] };
export type MetricsProjects = {
  items: { project: MetricsProjectRef; children: { status: string; tasks: MetricsCount }[]; blockers: MetricsBlockers; lastActivityAt: Date | null }[];
  truncated: boolean;
};
export type MetricsProjectsNotStarted = { total: number; truncated: boolean; items: { project: MetricsProjectRef; createdAt: Date; ageSeconds: number }[] };
export type MetricsWorkers = { active: MetricsCount; idle: MetricsCount; overdue: MetricsCount; inop: MetricsCount };
export type MetricsFlow = { completed: MetricsCount; started: MetricsCount };

const STATUSES = ['BACKLOG', 'PENDING', 'STARTED', 'FINISHED', 'CANCELLED'] as const;
const PROJECT_ZERO = 'AT0';
/** Maximum handle depth enforced by chk_agent_tasks_handle; pinned to the live database constraint. */
export const METRICS_MAX_PROJECT_DEPTH = 16;

/**
 * #4997 (cor:agt:150, What a project counts; R4 "count once, nearest marked ancestor"): a LATERAL subquery yielding the
 * handle and id of the nearest marked ancestor of the row aliased `t`, or no row when it has none. A handle is the dotted
 * path of its ancestors (fixed at creation, at most 16 levels), so each prefix of `t.handle` is exactly one ancestor; each
 * is an index lookup on the (app_id, handle) unique, deepest first, in `t`'s own App. The explicit 16-row bound matches
 * chk_agent_tasks_handle (agent-task-number-invariants.sql): a row-dependent generate_series is estimated at 1000
 * rows and can cause PostgreSQL to rebuild a hash of every project for every task instead of using those index lookups. The
 * numeric constant is emitted as SQL text so generic prepared plans see the bound too.
 * `self` says whether `t` itself counts:
 * report 1 asks which project a task belongs to, and a project belongs to itself (as S1 placed a top-level project under its
 * own row); report 2 counts the tasks under a project, and a project is never counted under itself.
 */
const nearestProjectSql = (self: boolean) => Prisma.sql`LATERAL (
  SELECT m.id, m.handle FROM generate_series(${Prisma.raw(String(METRICS_MAX_PROJECT_DEPTH))}, 1, -1) AS d(n)
  JOIN agent_tasks m ON m.app_id = t.app_id AND m.is_project AND m.handle = array_to_string((string_to_array(t.handle, '.'))[1:d.n], '.')
  WHERE d.n <= cardinality(string_to_array(t.handle, '.')) - ${self ? 0 : 1}::int
  ORDER BY d.n DESC LIMIT 1
) np ON true`;

/**
 * Report 1 (cor:agt:150:01): STARTED owned tasks, grouped by the task's OWNER (never its assignee; the owner's role is
 * not consulted) and by project. An owned task names an issue reference or source, so a STARTED task that tracks no
 * external work is not counted. A task's project is the nearest marked task among itself and its ancestors (#4997); with
 * none it is in `AT0`, the visible "No project".
 */
export async function loadStartedOwned(db: Db, appId: string): Promise<MetricsStartedOwned> {
  const owned = Prisma.sql`t.app_id = ${appId} AND t.status = 'started' AND (COALESCE(btrim(t.source), '') <> '' OR t.external_id IS NOT NULL)`;
  const cap = METRICS_IDS_CAP;
  const [all, owners, cells] = await Promise.all([
    db.$queryRaw<{ total: number; ids: string[] | null }[]>(Prisma.sql`
      SELECT count(*)::int AS total, (array_agg(t.id ORDER BY t.created_at, t.id))[1:${cap}] AS ids FROM agent_tasks t WHERE ${owned}`),
    db.$queryRaw<{ workerId: string | null; userId: string | null; total: number; ids: string[] }[]>(Prisma.sql`
      SELECT t.owner_worker_id AS "workerId", t.owner_user_id AS "userId", count(*)::int AS total,
             (array_agg(t.id ORDER BY t.created_at, t.id))[1:${cap}] AS ids
      FROM agent_tasks t WHERE ${owned} GROUP BY t.owner_worker_id, t.owner_user_id
      ORDER BY total DESC, owner_worker_id NULLS LAST, owner_user_id NULLS LAST LIMIT ${METRICS_GROUP_CAP + 1}`),
    db.$queryRaw<{ workerId: string | null; userId: string | null; project: string; total: number; ids: string[] }[]>(Prisma.sql`
      SELECT "workerId", "userId", project, total, ids FROM (
        SELECT "workerId", "userId", project, count(*)::int AS total,
               (array_agg(id ORDER BY created_at, id))[1:${cap}] AS ids,
               row_number() OVER (PARTITION BY "workerId", "userId" ORDER BY count(*) DESC, project) AS rn
        FROM (
          SELECT t.id, t.created_at, t.owner_worker_id AS "workerId", t.owner_user_id AS "userId", COALESCE(np.handle, ${PROJECT_ZERO}) AS project
          FROM agent_tasks t LEFT JOIN ${nearestProjectSql(true)} WHERE ${owned}
        ) placed GROUP BY "workerId", "userId", project
      ) g WHERE rn <= ${METRICS_GROUP_CAP + 1} ORDER BY "workerId" NULLS LAST, "userId" NULLS LAST, rn`),
  ]);
  const shown = owners.slice(0, METRICS_GROUP_CAP);
  const keyOf = (o: { workerId: string | null; userId: string | null }) => `${o.workerId ?? ''}|${o.userId ?? ''}`;
  // #4850: the cells grouped by owner once (they arrive ordered by owner, then rank), so the regroup is linear in the cells.
  const cellsByOwner = new Map<string, typeof cells>();
  for (const c of cells) {
    const k = keyOf(c);
    const list = cellsByOwner.get(k);
    if (list) list.push(c); else cellsByOwner.set(k, [c]);
  }
  const handles = [...new Set(shown.flatMap((o) => (cellsByOwner.get(keyOf(o)) ?? []).map((c) => c.project)))];
  const projectRows = handles.length
    ? await db.agentTask.findMany({
        where: { appId, handle: { in: handles }, OR: [{ isProject: true }, { handle: PROJECT_ZERO, parentTaskId: null }] },
        select: { id: true, handle: true, title: true },
      })
    : [];
  const projects = new Map(projectRows.map((p) => [p.handle as string, p]));
  const refOf = (handle: string): MetricsProjectRef => {
    const p = projects.get(handle);
    return { handle, taskId: p?.id ?? null, title: p?.title ?? null, noProject: handle === PROJECT_ZERO };
  };
  return {
    all: count(all[0]?.total ?? 0, all[0]?.ids ?? null),
    ownersTruncated: owners.length > METRICS_GROUP_CAP,
    byOwner: shown.map((o) => {
      const mine = cellsByOwner.get(keyOf(o)) ?? [];
      return {
        workerId: o.workerId, userId: o.userId, tasks: count(o.total, o.ids),
        projectsTruncated: mine.length > METRICS_GROUP_CAP,
        byProject: mine.slice(0, METRICS_GROUP_CAP).map((c) => ({ project: refOf(c.project), tasks: count(c.total, c.ids) })),
      };
    }),
  };
}

/**
 * Report 2: STARTED projects, each with the tasks counted under it by every status. A project is a task carrying the
 * project marker, at any depth (#4997; cor:agt:050:01 Project marker, cor:agt:150 A project). Its tasks are exactly those
 * whose nearest marked proper ancestor it is, at any depth (R4): a nested marked task is one of them, and the tasks below
 * that one count under it instead, never twice.
 */
export async function loadStartedProjects(db: Db, appId: string): Promise<MetricsProjects> {
  const rows = await db.agentTask.findMany({
    where: { appId, isProject: true, status: 'started' },
    select: { id: true, handle: true, title: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: METRICS_GROUP_CAP + 1,
  });
  const shown = rows.slice(0, METRICS_GROUP_CAP);
  // Candidates are the tasks below a shown project (a handle prefix); each is then placed under its nearest marked
  // ancestor, which may be a nested project rather than the shown one, and kept only when that ancestor is shown.
  const children = shown.length
    ? await db.$queryRaw<{ parentId: string; status: string; total: number; ids: string[] }[]>(Prisma.sql`
        SELECT np.id AS "parentId", t.status, count(*)::int AS total, (array_agg(t.id ORDER BY t.created_at, t.id))[1:${METRICS_IDS_CAP}] AS ids
        FROM agent_tasks t JOIN ${nearestProjectSql(false)}
        WHERE t.app_id = ${appId} AND t.handle LIKE ANY(${shown.map((p) => `${p.handle as string}.%`)}::text[])
          AND np.id = ANY(${shown.map((p) => p.id)}::text[])
        GROUP BY np.id, t.status`)
    : [];
  const [blockers, activity] = shown.length ? await Promise.all([loadProjectBlockers(db, appId, shown), loadProjectActivity(db, appId, shown)]) : [new Map<string, MetricsBlockers>(), new Map<string, Date>()];
  return {
    truncated: rows.length > METRICS_GROUP_CAP,
    items: shown.map((p) => ({
      project: { handle: p.handle as string, taskId: p.id, title: p.title, noProject: false },
      children: STATUSES.map((status) => {
        const c = children.find((r) => r.parentId === p.id && r.status.toUpperCase() === status);
        return { status, tasks: count(c?.total ?? 0, c?.ids ?? null) };
      }),
      blockers: blockers.get(p.id) ?? { total: 0, truncated: false, entries: [] },
      lastActivityAt: activity.get(p.id) ?? null,
    })),
  };
}

type ShownProject = { id: string; handle: string | null };
const likeAny = (shown: ShownProject[]) => shown.map((p) => `${p.handle as string}.%`);

/**
 * #6313 (blockers per project): the member tasks whose `blocked` flag is set, one entry per (blocked task, OPEN blocker) pair, an open
 * blocker being one that is not finished or cancelled (prisma/task-blocker-invariants.sql). Membership is the nearest marked proper
 * ancestor, as the status counts above. Newest `agent_task_blockers.created_at` first, then ids; at most {@link METRICS_IDS_CAP} per
 * project with the exact pair `total`. ONE statement for every shown project.
 */
async function loadProjectBlockers(db: Db, appId: string, shown: ShownProject[]): Promise<Map<string, MetricsBlockers>> {
  type Row = {
    projectId: string; total: number;
    bId: string; bHandle: string; bWorker: string | null; bUser: string | null;
    kId: string; kHandle: string; kWorker: string | null; kUser: string | null;
  };
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`
    SELECT * FROM (
      SELECT np.id AS "projectId", count(*) OVER (PARTITION BY np.id)::int AS total,
             row_number() OVER (PARTITION BY np.id ORDER BY b.created_at DESC, t.id, k.id) AS rn,
             t.id AS "bId", t.handle AS "bHandle", t.assignee_worker_id AS "bWorker", t.assignee_user_id AS "bUser",
             k.id AS "kId", k.handle AS "kHandle", k.assignee_worker_id AS "kWorker", k.assignee_user_id AS "kUser",
             b.created_at AS "createdAt"
      FROM agent_tasks t JOIN ${nearestProjectSql(false)}
      JOIN agent_task_blockers b ON b.task_id = t.id
      JOIN agent_tasks k ON k.id = b.blocker_task_id AND k.app_id = t.app_id AND k.status NOT IN ('finished', 'cancelled')
      WHERE t.app_id = ${appId} AND t.blocked AND t.handle LIKE ANY(${likeAny(shown)}::text[])
        AND np.id = ANY(${shown.map((p) => p.id)}::text[])
    ) x WHERE rn <= ${METRICS_IDS_CAP} ORDER BY "projectId", rn`);
  const out = new Map<string, MetricsBlockers>();
  for (const r of rows) {
    const list = out.get(r.projectId) ?? { total: r.total, truncated: r.total > METRICS_IDS_CAP, entries: [] };
    list.entries.push({
      blocked: { id: r.bId, handle: r.bHandle, name: null, assigneeWorkerId: r.bWorker, assigneeUserId: r.bUser },
      blocker: { id: r.kId, handle: r.kHandle, name: null, assigneeWorkerId: r.kWorker, assigneeUserId: r.kUser },
    });
    out.set(r.projectId, list);
  }
  return out;
}

/**
 * #6313 (last activity): the latest time among the member tasks' task events and assignment events, less the passive types
 * ({@link PASSIVE_EVENT_TYPES}), the exclusion every activity predicate uses. Alarms are other types, and a row with a severity is
 * left out as well; `pr.*` and `review.*` events are not in the counted sets. A project with no counted event has no entry (null).
 */
async function loadProjectActivity(db: Db, appId: string, shown: ShownProject[]): Promise<Map<string, Date>> {
  const passive = new Set<string>(PASSIVE_EVENT_TYPES);
  const counted = [...TASK_EVENT_TYPES, ...ASSIGNMENT_EVENT_TYPES].filter((t) => !passive.has(t));
  const rows = await db.$queryRaw<{ projectId: string; at: Date }[]>(Prisma.sql`
    SELECT np.id AS "projectId", max(e.created_at) AS at
    FROM agent_team_events e JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
    JOIN ${nearestProjectSql(false)}
    WHERE e.app_id = ${appId} AND e.severity IS NULL AND e.type = ANY(${counted}::text[])
      AND t.handle LIKE ANY(${likeAny(shown)}::text[]) AND np.id = ANY(${shown.map((p) => p.id)}::text[])
    GROUP BY np.id`);
  return new Map(rows.map((r) => [r.projectId, r.at]));
}

/**
 * #6313 (projects not started): a PENDING project with at least one OPEN member task (backlog, pending or started) that has an
 * assignee. Bounded like the started list: {@link METRICS_GROUP_CAP}, the exact `total`, `truncated`, by creation (`created_at`,
 * then `id`); the age counts from the project's `createdAt` to `asOf`. The eligible nearest-project ids come from one pass over the
 * open assigned tasks and are joined once (a MATERIALIZED CTE: the planner chose an 18 s plan for the correlated EXISTS and a bare IN on a freshly loaded table, #6313).
 */
export async function loadProjectsNotStarted(db: Db, appId: string, asOf: Date): Promise<MetricsProjectsNotStarted> {
  const rows = await db.$queryRaw<{ id: string; handle: string; title: string; createdAt: Date; total: number }[]>(Prisma.sql`
    WITH eligible AS MATERIALIZED (
      SELECT DISTINCT np.id FROM agent_tasks t JOIN ${nearestProjectSql(false)}
      WHERE t.app_id = ${appId} AND t.status IN ('backlog', 'pending', 'started')
        AND (t.assignee_worker_id IS NOT NULL OR t.assignee_user_id IS NOT NULL))
    SELECT p.id, p.handle, p.title, p.created_at AS "createdAt", count(*) OVER ()::int AS total
    FROM agent_tasks p JOIN eligible e ON e.id = p.id
    WHERE p.app_id = ${appId} AND p.is_project AND p.status = 'pending'
    ORDER BY p.created_at, p.id LIMIT ${METRICS_GROUP_CAP}`);
  const total = rows[0]?.total ?? 0;
  return {
    total, truncated: total > rows.length,
    items: rows.map((r) => ({
      project: { handle: r.handle, taskId: r.id, title: r.title, noProject: false },
      createdAt: r.createdAt, ageSeconds: Math.max(0, Math.floor((asOf.getTime() - r.createdAt.getTime()) / 1000)),
    })),
  };
}

/** The stall alarms an overdue worker can hold (cor:agt:150:04; cor:agt:050:14, :15). Owner-unreactive and unassignable are not overdue clauses. */
const OVERDUE_ALARM_TYPES = ['stall.not-started', 'stall.no-progress', 'stall.finish-by'];

/** The workers that are the ASSIGNEE of an open task with a stall alarm in effect: unacknowledged, its episode not ended (cor:agt:050:20). */
async function overdueWorkerIds(db: Db, appId: string, now: Date): Promise<Set<string>> {
  const rows = await db.$queryRaw<{ workerId: string; appId: string; taskId: string; type: string; episodeStart: Date | null }[]>(Prisma.sql`
    SELECT t.assignee_worker_id AS "workerId", e.app_id AS "appId", e.task_id AS "taskId", e.type, e.episode_start AS "episodeStart"
    FROM agent_team_events e JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
    WHERE e.app_id = ${appId} AND e.severity = 'alarm' AND e.acknowledged_at IS NULL
      AND e.type = ANY(${OVERDUE_ALARM_TYPES}::text[])
      -- #7108: a recorded escalation end takes the alarm out of effect for good; the live classification below catches
      -- an end no pass has recorded yet.
      AND NOT EXISTS (SELECT 1 FROM alarm_escalation_ends z WHERE z.event_id = e.id)
      AND t.status IN ('pending', 'started') AND t.assignee_worker_id IS NOT NULL`);
  // The roster's own classification of an ended episode: one loader, so the two cannot disagree.
  const ended = await endedAlarmEpisodes(db, rows, now);
  return new Set(rows.filter((r) => !(r.episodeStart && ended.has(alarmEpisodeKey(r.taskId, r.type, r.episodeStart)))).map((r) => r.workerId));
}

/**
 * Report 3 (cor:agt:150:02-:05) over the roster's workers (retired ones left out). `inop` reads the roster-state clause only:
 * the terminal-report clause of :05 has no corpus definition yet and is not invented here.
 */
export function countRosterWorkers(entries: Awaited<ReturnType<typeof loadTeamRoster>>, overdue: Set<string>): MetricsWorkers {
  const pick = (f: (e: (typeof entries)[number]) => boolean) => {
    const ids = entries.filter(f).map((e) => e.workerId).sort();
    return count(ids.length, ids);
  };
  return {
    active: pick((e) => e.startedTaskIds.length > 0),
    idle: pick((e) => e.state === 'AVAILABLE' && e.startedTaskIds.length === 0 && e.pendingTaskIds.length === 0),
    overdue: pick((e) => overdue.has(e.workerId)),
    inop: pick((e) => e.state === 'UNAVAILABLE' || e.state === 'NO_FAMILY' || e.state === 'NOT_LAUNCHABLE' || e.state === 'UNBOUND'),
  };
}

export async function loadWorkerCounts(db: Db, appId: string, now: Date): Promise<MetricsWorkers> {
  const [entries, overdue] = await Promise.all([loadTeamRoster(db, appId, now), overdueWorkerIds(db, appId, now)]);
  return countRosterWorkers(entries, overdue);
}

/**
 * Report 4: tasks completed in `[since, until)` by `finishedAt` (status FINISHED only: a cancelled task or a null
 * `finishedAt` never counts) and tasks started in it by `startedAt`.
 */
export async function loadFlow(db: Db, appId: string, since: Date, until: Date): Promise<MetricsFlow> {
  const bound = (field: 'finishedAt' | 'startedAt', extra: Prisma.AgentTaskWhereInput) =>
    ({ appId, ...extra, [field]: { gte: since, lt: until } }) as Prisma.AgentTaskWhereInput;
  const read = async (where: Prisma.AgentTaskWhereInput) => {
    const [total, rows] = await Promise.all([
      db.agentTask.count({ where }),
      db.agentTask.findMany({ where, select: { id: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: METRICS_IDS_CAP }),
    ]);
    return count(total, rows.map((r) => r.id));
  };
  const [completed, started] = await Promise.all([read(bound('finishedAt', { status: 'finished' })), read(bound('startedAt', {}))]);
  return { completed, started };
}

/** Every count in a metrics report, wherever it sits (the report shapes above). */
function* countsOf(v: unknown): Generator<MetricsCount> {
  if (!v || typeof v !== 'object') return;
  if (Array.isArray(v)) { for (const x of v) yield* countsOf(x); return; }
  const o = v as Record<string, unknown>;
  if (Array.isArray(o.ids) && Array.isArray(o.named) && 'total' in o) { yield o as unknown as MetricsCount; return; }
  for (const x of Object.values(o)) yield* countsOf(x);
}

/** Every task ref in a metrics report (#6313: the tasks of a blocker entry). */
function* refsOf(v: unknown): Generator<MetricsTaskRef> {
  if (!v || typeof v !== 'object') return;
  if (Array.isArray(v)) { for (const x of v) yield* refsOf(x); return; }
  const o = v as Record<string, unknown>;
  if (typeof o.id === 'string' && typeof o.handle === 'string' && 'assigneeWorkerId' in o && 'name' in o) { yield o as unknown as MetricsTaskRef; return; }
  for (const x of Object.values(o)) yield* refsOf(x);
}

/**
 * #4992 (Refs hadron-portal#2535 item 3): names every id the counts hold, so a client drills down with no read per id.
 * ONE batch for the whole response: at most one statement for the distinct task ids (their titles) and one for the
 * distinct worker ids (their names), however many counts, owners or ids there are; a response holds at most
 * {@link METRICS_IDS_CAP} ids per count, so the batch is bounded the same way.
 *
 * GATE: a name rides the gate of the count it sits in. The caller passes only the reports the reader may see: the task
 * reports (1, 2, 4) only when the reader may read the App's tasks (cor:agt:050:21), the worker report on the roster audience.
 * A report that is not passed is null and is never read. Both statements are bound to `appId`, so an id of another App
 * reads as a missing one: its name stays null. The name is the task title or the worker name and nothing else.
 */
export async function attachMetricNames(db: Db, appId: string, reports: { tasks?: unknown[]; workers?: unknown[] }): Promise<void> {
  const taskCounts = [...countsOf(reports.tasks ?? [])];
  const workerCounts = [...countsOf(reports.workers ?? [])];
  const distinct = (cs: MetricsCount[]) => [...new Set(cs.flatMap((c) => c.ids))];
  const taskRefs = [...refsOf(reports.tasks ?? [])];
  const taskIds = [...new Set([...distinct(taskCounts), ...taskRefs.map((r) => r.id)])];
  const workerIds = distinct(workerCounts);
  const [titles, names] = await Promise.all([
    taskIds.length
      ? db.$queryRaw<{ id: string; title: string }[]>(Prisma.sql`SELECT id, title FROM agent_tasks WHERE app_id = ${appId} AND id = ANY(${taskIds}::text[])`)
      : [],
    workerIds.length
      ? db.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`SELECT id, name FROM workers WHERE app_id = ${appId} AND id = ANY(${workerIds}::text[])`)
      : [],
  ]);
  const fill = (cs: MetricsCount[], by: Map<string, string>) => {
    for (const c of cs) for (const n of c.named) n.name = by.get(n.id) ?? null;
  };
  fill(taskCounts, new Map(titles.map((r) => [r.id, r.title])));
  const titleOf = new Map(titles.map((r) => [r.id, r.title]));
  for (const r of taskRefs) r.name = titleOf.get(r.id) ?? null;
  fill(workerCounts, new Map(names.map((r) => [r.id, r.name])));
}
