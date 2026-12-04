import { lockAppReportsTo } from '../../../platform/lib/workerReportsTo.js';
import { lockTaskGraph } from './blockers.js';
/**
 * #1707 — the matcher (cor:agt:060:05, :06; plan design:agent-tasks §5).
 *
 * The platform assigns a queued task (pending, no assignee — cor:agt:050:03)
 * to a worker FREE FOR WORK that has the task's role, runs as an allowed model
 * family, and isn't excluded by name; among those, the one assigned least
 * recently. No language model is involved anywhere.
 *
 * FREE FOR WORK (060:05): in the App and not retired; the assignee of fewer
 * pending or started tasks than its Agent's open-task limit (`Agent.openTaskLimit`,
 * default 1: the assignee of none; Holger, 2026-12-01); available for work (060:01: neither its own record
 * nor its family's says unavailable, so a stalled worker is out); and has a
 * model family — its binding's (newest open session's, quiet or not) when
 * bound, else one a live host registration can launch it as (060:04). A worker kept bound after a finished
 * task (`closeSessionWhenDone: false`) is free and keeps its family.
 *
 * WHO IS MATCHED (`matchable`, shipped with T6, #1709; #3815 V16): a BOUND
 * worker while its session is OPEN, live or quiet (a quiet session is not gone,
 * #1114), and has reported a family; the assignment reaches it through that
 * session and no host start is issued (`needsHostStart`; V16 narrows
 * cor:agt:070:08 to a worker with no open session, Proposed there, #4226). An UNBOUND worker when a live host
 * registration can launch it, as one of the families that host lists
 * (`MATCH_UNBOUND_LAUNCHABLE`; the assignment then issues a `worker.start`). That restriction is the matcher's; the family
 * still follows the binding (#1723 review, Diego P2-2), and the roster still
 * reports a quiet bound worker as free (`liveSession` tells them apart).
 * #1709 (T6): a worker waiting on a session end (cor:agt:050:10: an open
 * request whose session is still open, or an outstanding `worker.end`) is not
 * matched either (`endingSession`), so new work never lands in a session the
 * platform is about to end. Also the matcher's restriction, Proposed: free for
 * work (060:05) is unchanged, and the roster still shows such a worker free.
 *
 * TIER (#2252 D1, cor:agt:060:06): a task may name `minTier` (low < mid < high). Eligible = the filters above AND tier >=
 * minTier, where a worker's tier is its binding model's (`tierOf`) while bound; an UNBOUND worker's is the lowest tier
 * of the models its in-effect host assignments name on live hosts (#4232, S9 of #4229; `workerTier`, `tierOfAssignedModel`).
 * Unknown (no binding and no assigned model, or one the mapping can't place) is never eligible under a minimum. Among the eligible, the lowest sufficient tier wins, then least recently assigned; with no
 * minimum the cheapest KNOWN tier goes first and an unknown one last. A tier never admits a worker the role, family,
 * exclusion or name rule keeps out. The hard bound is re-read on the deciding row in `stillFreeAs`; the preference
 * order is the pass's snapshot. No `maxTier`, no downshift, no launch change.
 *
 * RUN SETTINGS (#4291, S14 of #4229; cor:agt:060:04 and :06, Proposed; Peter's ruling, team chat #110659). An UNBOUND
 * worker's family and model are its RECORD's last used (`unboundRunView`): the host's own statement (the registered
 * family, the assignment's model) only stands in for a record that holds nothing. A task's own run settings are not
 * requirements: a worker with an open session, and a long-lived one, is judged exactly as before, on its session or its
 * record. Only for an unbound SHORT_LIVED worker a live host can launch, the launch applies the task's settings, so
 * familyIn, familyNotIn and minTier are judged on what it would run as, one dimension at a time (`launchedAs`): the
 * task's setting where it has one, else the record. `stillFreeAs` re-decides the same under the locks.
 *
 * INTERIM until Holger rules (060:06 open questions, #1707): a never-assigned
 * worker ranks as least recent; ties break by name, then id; the oldest
 * queued task is served first (Proposed). A family is a MATCHING input, never
 * an authorization input — nothing here grants anything on the strength of it.
 *
 * CONCURRENCY. Several runs may overlap (event triggers, the sweep, other
 * instances). Each assignment is its own READ COMMITTED transaction:
 *   1. the App's authority anchor, SHARED — an uninstall or delete either
 *      committed first (the task is left alone) or waits;
 *   2. a transaction-scoped advisory lock on the WORKER, taken with
 *      `$executeRaw` (`$queryRaw` can't deserialize the void return), which
 *      serializes the free-for-work re-check with the assignment: a second run
 *      waiting on the same worker re-checks after the first commits, sees the
 *      task it was just given, and moves on. READ COMMITTED on purpose: a
 *      SERIALIZABLE snapshot would predate the wait
 *      (findings:serializable-advisory-wait-keeps-old-snapshot);
 *   3. the worker row FOR SHARE, so a retire either committed first or waits;
 *   4. a guarded `updateMany` on (`status = pending`, no assignee): two runs
 *      can never both assign one task — the loser's update matches no row.
 */

import { lockWorkersForAssignment } from '../../../platform/lib/agentTasks/workerLock.js';
import { afterWaits, anchorNow, coveringSignals, liveSql, lockStopFence, timeStoppedWorkers, type StopSignal } from '../../../team/lib/stopSignals/state.js';
import { generateId } from '../../../../shared/lib/id.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { OPEN_SESSION_PLACEMENT_JOIN } from '../../../platform/lib/sessionPlacement.js';
import { type Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { loadAppWorkerActivity, loadWorkersActivity } from '../../../platform/api/graphql/schema/resolvers.worker.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { loadAvailabilityByFamily, loadFamilyAvailability, type WorkerAvailabilityView } from './availability.js';
import { modelOfFamily, recordIsEmpty, runFamilyOf, taskRunSettingsOf, workerRunRecordOf, type TaskRunSettings, type WorkerRunRecord } from './runSettings.js';
import { appendTaskEvent, ASSIGNED_EVENT_TYPES, PLATFORM_ACTOR } from './events.js';
import { loadLaunchable } from '../../../team/lib/agentTasks/hosts.js';
import { launchForAssignment } from '../../../team/lib/hostOperations/launch.js';
import { PENDING_SESSION_END_SQL } from '../../../team/lib/hostOperations/sessionEnd.js';
import { normalizeFamily, tierOf, tierOfAssignedModel, type ModelTier } from './family.js';
import { effectiveModelGroups, modelGroupsAllowed, normalizeModelGroupName, type EffectiveModelGroup } from './modelGroups.js';
import { combinationsOf, decisionClock, recordMatchOutcome, type Combination, type DbInstant } from './matchOutcomes.js';
import { locateTeamAgent } from '../../../platform/api/graphql/schema/resolvers.worker.js';

/** On since T6 (#1709): a host can start an unbound worker, so the matcher assigns to one (see the file header). */
export const MATCH_UNBOUND_LAUNCHABLE = true;
/** Queued tasks considered per App per run, oldest first. */
let QUEUE_PAGE = 500;
const OPEN_STATUSES = ['pending', 'started'];

type Db = PrismaClient | Prisma.TransactionClient;

// ── Requirements ──────────────────────────────────────────────────────────

/** A task's matching requirements, as T1 stores them (plan §3.1). */
export type Requirements = {
  /** Malformed legacy metadata is never interpreted as unconstrained work. */
  invalid?: boolean;
  role?: string;
  roles?: string[];
  teamWorkerId?: string;
  familyIn?: string[];
  familyNotIn?: string[];
  excludeWorkerIds?: string[];
  /**
   * #2252 D1 (cor:agt:060:06): the lowest tier the assignee may run at. A hard lower bound only: there is no `maxTier`
   * (a stored `maxTier` key makes the requirements `invalid`).
   */
  minTier?: ModelTier;
  /** #2831 S2 (cor:agt:060:12): group names (lowercase) the assignee's model must be in at least one of / in none of. */
  modelGroupIn?: string[];
  modelGroupNotIn?: string[];
};

const TIER_RANK: Readonly<Record<ModelTier, number>> = { low: 0, mid: 1, high: 2 };
const isTier = (v: unknown): v is ModelTier => v === 'low' || v === 'mid' || v === 'high';

export function parseRequirements(json: Prisma.JsonValue | null): Requirements {
  if (json == null) return {};
  if (typeof json !== 'object' || Array.isArray(json)) return { invalid: true };
  const r = json as Record<string, unknown>;
  let invalid = false;
  const list = (v: unknown, family = false): string[] | undefined => {
    if (v == null) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || (family && !normalizeFamily(x)))) {
      invalid = true;
      return undefined;
    }
    return v.map((x: string) => family ? normalizeFamily(x)! : x);
  };
  const roles = list(r.roles);
  if (roles && (roles.length === 0 || r.role != null)) invalid = true;
  if (r.teamWorkerId != null && (typeof r.teamWorkerId !== 'string' || !r.teamWorkerId.trim())) invalid = true;
  const familyIn = list(r.familyIn, true);
  const familyNotIn = list(r.familyNotIn, true);
  const excludeWorkerIds = list(r.excludeWorkerIds);
  const groupList = (v: unknown): string[] | undefined => {
    if (v == null) return undefined;
    const names = Array.isArray(v) ? v.map(normalizeModelGroupName) : null;
    if (!names || names.some((n) => n === null)) {
      invalid = true;
      return undefined;
    }
    return names as string[];
  };
  const modelGroupIn = groupList(r.modelGroupIn);
  const modelGroupNotIn = groupList(r.modelGroupNotIn);
  if (r.role != null && (typeof r.role !== 'string' || !r.role.trim())) invalid = true;
  if (familyIn && familyNotIn) invalid = true;
  // #2252 D1: a tier names a hard minimum or the requirements are unusable; never "no bound". `maxTier` is not a field,
  // so a stored one (any value, null included) is refused rather than ignored.
  if (r.minTier != null && !isTier(r.minTier)) invalid = true;
  if ('maxTier' in r) invalid = true;
  if (invalid) return { invalid: true };
  return {
    role: typeof r.role === 'string' ? r.role.trim() : undefined,
    familyIn, familyNotIn, excludeWorkerIds,
    ...(roles ? { roles: roles.map(r => r.trim()) } : {}),
    ...(typeof r.teamWorkerId === 'string' ? { teamWorkerId: r.teamWorkerId } : {}),
    ...(isTier(r.minTier) ? { minTier: r.minTier } : {}),
    ...(modelGroupIn ? { modelGroupIn } : {}),
    ...(modelGroupNotIn ? { modelGroupNotIn } : {}),
  };
}

/**
 * The App's effective model groups, live (cor:agt:060:12). `strict` refuses two Team Agents (the writers' typed
 * refusal); the matcher is not strict: with two candidates it reads the App's own groups only, so the pass still runs.
 */
export async function loadAppModelGroups(db: Db, appId: string, opts: { strict?: boolean } = {}): Promise<EffectiveModelGroup[]> {
  let teamAgentId: string | null = null;
  try {
    teamAgentId = (await locateTeamAgent({ db } as unknown as Context, appId, undefined)).id;
  } catch (e) {
    const code = (e as { extensions?: { code?: string } }).extensions?.code;
    if (code === 'TEAM_AGENT_NOT_FOUND' || (code === 'TEAM_AGENT_AMBIGUOUS' && !opts.strict)) teamAgentId = null;
    else throw e;
  }
  return effectiveModelGroups(db as Pick<Prisma.TransactionClient, 'modelGroup'>, appId, teamAgentId);
}

/**
 * #2252 D1 — the ONE tier rule, shared by the matcher, the assignment re-check and `recordStopHolds`.
 * The tier a worker runs at. Bound: its binding's model's. Unbound (#4232, S9): the lowest tier among the models its
 * in-effect host assignments name. Unknown (null) when no binding model or assigned model places it, or when any
 * assigned model is missing or unmapped (`tierOf` / `tierOfAssignedModel` return null for what they can't place;
 * nothing here guesses).
 */
export function workerTier(w: {
  bound: boolean; bindingModel: string | null; assignedModels?: readonly (string | null)[];
  /** #4291: the tier a launch for the task being judged would run at ({@link launchedAs}); undefined when the task changes none. */
  launchTier?: ModelTier | null;
}): ModelTier | null {
  if (w.bound) return tierOf(w.bindingModel);
  if (w.launchTier !== undefined) return w.launchTier;
  // #4232 (S9): an unbound worker runs as its host assignment says (S1a). The lowest tier among its in-effect
  // assignments on live hosts, since the host that starts it is not chosen here; one that names no model or one the
  // mapping can't place makes the tier unknown, and unknown never meets a minimum. The binding's model, once there is a
  // binding, always wins (the branch above): this is only what a worker with no binding is known to be launched as.
  const models = w.assignedModels ?? [];
  if (models.length === 0) return null;
  let lowest: ModelTier | null = null;
  for (const m of models) {
    const t = tierOfAssignedModel(m);
    if (t === null) return null;
    if (lowest === null || TIER_RANK[t] < TIER_RANK[lowest]) lowest = t;
  }
  return lowest;
}

/** May a worker of `tier` take a task with these requirements? No minimum admits all; under a minimum, unknown never. */
export function tierAllowed(req: Requirements, tier: ModelTier | null): boolean {
  if (!req.minTier) return true;
  return tier !== null && TIER_RANK[tier] >= TIER_RANK[req.minTier];
}

/** Cheapest known tier first, unknown last (cor:agt:060:06, R191). Lower sorts first. */
export function tierPreference(tier: ModelTier | null): number {
  return tier === null ? Object.keys(TIER_RANK).length : TIER_RANK[tier];
}

/**
 * The family a free worker would take this task as, or null: `eligibleFamily` (role, family, exclusion, name) AND the
 * tier rule. A tier never admits a worker the other rules keep out.
 */
export function eligibleFor(
  req: Requirements,
  w: { id: string; role: string | null; freeFamilies: string[]; bound: boolean; bindingModel: string | null; assignedModels?: readonly (string | null)[]; launchTier?: ModelTier | null },
  groups: EffectiveModelGroup[] = [],
): string | null {
  // #2831 S2: groups read the BINDING's model only, so an unbound worker is in no group (fails every In, passes every NotIn),
  // even when its assignment names a model: groups are not fed from assignments (#4232 leaves that to its own slice).
  if (!modelGroupsAllowed(req, w.bound ? w.bindingModel : null, groups)) return null;
  return tierAllowed(req, workerTier(w)) ? eligibleFamily(req, w) : null;
}

function familyAllowed(req: Requirements, family: string): boolean {
  if (req.familyIn) return req.familyIn.includes(family);
  if (req.familyNotIn) return !req.familyNotIn.includes(family);
  return true;
}

/**
 * The family a free worker would take this task as, or null when it isn't
 * eligible (cor:agt:060:06): excluded by name, another role, or no family it
 * can run as is allowed. Roles compare case-insensitively.
 */
export function eligibleFamily(req: Requirements, w: { id: string; role: string | null; freeFamilies: string[] }): string | null {
  if (req.invalid || (req.familyIn && req.familyNotIn)) return null;
  if (req.excludeWorkerIds?.includes(w.id)) return null;
  if (!roleAllowed(req, w.role)) return null;
  return w.freeFamilies.map(normalizeFamily).find((f): f is string => f !== null && familyAllowed(req, f)) ?? null;
}

/** Any one role; the old one-role path uses the identical comparison. */
function roleAllowed(req: Requirements, role: string | null): boolean {
  return req.roles ? req.roles.some(r => r.toLowerCase() === (role ?? '').toLowerCase())
    : !req.role || (role ?? '').toLowerCase() === req.role.toLowerCase();
}

/** #2830: one bounded snapshot of the App's graph; null reportsTo joins every pool (V11). */
export async function matchingTeamPool(db: Db, appId: string, leadId: string): Promise<Set<string>> {
  const rows = await db.worker.findMany({ where: { appId }, select: { id: true, reportsToWorkerId: true, retiredAt: true } });
  if (!rows.some(w => w.id === leadId && !w.retiredAt)) return new Set();
  const graph = new Map(rows.map(w => [w.id, w.reportsToWorkerId]));
  const pool = new Set<string>();
  for (const w of rows) {
    if (w.retiredAt) continue;
    if (w.id === leadId || w.reportsToWorkerId === null) { pool.add(w.id); continue; }
    const seen = new Set<string>();
    let next: string | null | undefined = w.reportsToWorkerId;
    for (let depth = 0; next && depth < 1000 && !seen.has(next); depth++) {
      if (next === leadId) { pool.add(w.id); break; }
      seen.add(next); next = graph.get(next);
    }
  }
  return pool;
}

/**
 * Least recently assigned first (cor:agt:060:06). Never assigned ranks as
 * least recent; ties break by name (case-insensitive, then exact), then id
 * (#1707 interim).
 */
export function compareRank(
  a: { id: string; name: string; lastAssignedAt: Date | null },
  b: { id: string; name: string; lastAssignedAt: Date | null },
): number {
  const ta = a.lastAssignedAt?.getTime() ?? -Infinity;
  const tb = b.lastAssignedAt?.getTime() ?? -Infinity;
  if (ta !== tb) return ta < tb ? -1 : 1;
  const na = a.name.toLowerCase();
  const nb = b.name.toLowerCase();
  if (na !== nb) return na < nb ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ── Free for work ─────────────────────────────────────────────────────────

/** Everything free for work reads, per worker of one App — shared by the matcher and the roster. */
export type WorkerWorkState = {
  usesTasks: boolean;
  id: string;
  appId: string;
  name: string;
  slug: string;
  role: string | null;
  /** Bound: has an OPEN session — live or quiet (cor:agt:060:04 follows the binding). */
  bound: boolean;
  /** Has a LIVE session (cor:agt:020:11): decides whether a start is issued, never whether the worker is matched. */
  live: boolean;
  /** #3815: an open session inside any hard expiry, quiet or not: what matching asks of a BOUND worker. */
  openSession: boolean;
  /** The binding's family (its newest open session's); null when unbound or it reported none. */
  bindingFamily: string | null;
  /** Advisory model metadata from that same binding; never a matching input. */
  bindingModel: string | null;
  modelReportedAt: Date | null;
  lastActiveAt: Date | null;
  /** Families a live host registration can launch it as. */
  launchableFamilies: string[];
  /** #4232: the models its in-effect host assignments name (null: none named); an unbound worker's tier reads these. */
  assignedModels: (string | null)[];
  /** #1709: waiting on a session end (an open request, or an outstanding `worker.end`); not matched meanwhile. */
  endingSession: boolean;
  /** The families it can run as now (060:04): its binding's when bound, else its launchable ones. */
  families: string[];
  availability: WorkerAvailabilityView;
  /** Pending or started tasks it is the assignee of. */
  openTaskCount: number;
  /**
   * How many of those the matcher lets it hold (`Agent.openTaskLimit`, from 1): its open session's Agent's when it has
   * one, else its own Agent's. Unlike role and `usesTasks` (#2458), EVERY reader gets the session Agent's limit, not
   * only the matcher: the roster, saturation, utilization and lead cadence must report the capacity the matcher uses
   * (review F1, Andi).
   */
  openTaskLimit: number;
  /**
   * One of its open tasks ends its session when it finishes (`closeSessionWhenDone`). Such a task never shares a
   * worker through the matcher (review F2, Andi): the worker has no room while it holds one. See {@link soloIfSessionEnding}.
   */
  holdsSessionEndingTask: boolean;
  /** Families it is free for work as now: `families` whose availability allows it. */
  freeFamilies: string[];
  /** cor:agt:060:05. */
  free: boolean;
  lastAssignedAt: Date | null;
  /**
   * #4291: a launch sets this worker's run settings: it is unbound, its Agent is SHORT_LIVED, and a live host can launch
   * it. Only then does a task's own setting take part in matching ({@link launchedAs}).
   */
  launchSets: boolean;
  /** #4291: the worker's record of what its session last reported (cor:agt:060:04); what it runs as while unbound. */
  lastUsed: WorkerRunRecord;
  /** #4291: free for work but for the family (060:05): under its open-task limit and its own record leaves it available. */
  freeApartFromFamily: boolean;
  /** #4291: set only on a task's view of the worker ({@link launchedAs}): the tier that task's launch would run at. */
  launchTier?: ModelTier | null;
};

/**
 * #4291 (cor:agt:060:04, Proposed; decisions 2 and 7) — what an UNBOUND worker runs as: its record's last used, and
 * the host's own statement only for a record that holds nothing (the gate's ruling: the launcher profile seeds only an
 * empty record). A worker no live host can launch has no family, whatever its record says. A record with no family
 * still launches as the host's.
 */
export function unboundRunView(
  record: WorkerRunRecord, launchableFamilies: string[], assignedModels: (string | null)[],
): { families: string[]; models: (string | null)[] } {
  if (launchableFamilies.length === 0 || recordIsEmpty(record)) return { families: launchableFamilies, models: assignedModels };
  // The record's model counts only as its own family's (`modelOfFamily`): a model left over from another family places no tier.
  return { families: record.family ? [record.family] : launchableFamilies, models: [modelOfFamily(record.family, record.model)] };
}

/**
 * #4291 — what a task's own run settings change about a launch, per dimension: the family it names (or its exact model
 * implies), and the tier (its generic tier, or its exact model's; unknown when it moves the worker to another family,
 * whose model the record does not hold). `undefined` tier: the task changes none. Null when it changes neither.
 */
export function launchOverride(run: TaskRunSettings | null, baseFamilies: readonly string[]): { family: string | null; tier: ModelTier | null | undefined } | null {
  if (!run) return null;
  const family = runFamilyOf(run);
  const tier = run.tier ?? (run.model ? tierOfAssignedModel(run.model) : family && !baseFamilies.includes(family) ? null : undefined);
  return family || tier !== undefined ? { family, tier } : null;
}

/**
 * #4291 (Peter #110659) — the worker as one task's launch would run it. Unchanged unless a launch sets its settings
 * (`launchSets`) and the task names some: then its family is the task's (free for work as it only while the App leaves
 * that family available, cor:agt:060:03), and its tier the task's. Every other field, and every other worker, is as
 * loaded, so a bound or long-lived worker is never judged on a task's settings.
 */
export function launchedAs<W extends Pick<WorkerWorkState, 'launchSets' | 'freeApartFromFamily' | 'families' | 'freeFamilies' | 'free'> & { launchTier?: ModelTier | null }>(
  w: W, run: TaskRunSettings | null, familyAvailable: (family: string) => boolean,
): W {
  if (!w.launchSets) return w;
  const o = launchOverride(run, w.families);
  if (!o) return w;
  let v = w;
  if (o.family) {
    const freeFamilies = w.freeApartFromFamily && familyAvailable(o.family) ? [o.family] : [];
    v = { ...v, families: [o.family], freeFamilies, free: freeFamilies.length > 0 };
  }
  if (o.tier !== undefined) v = { ...v, launchTier: o.tier };
  return v;
}

/** The App's availability of the families the given tasks' run settings name, loaded once per new family. */
function familyAvailabilityCache(db: Db, appId: string, now: Date) {
  const known = new Map<string, boolean>();
  return {
    async ensure(run: TaskRunSettings | null): Promise<void> {
      const family = runFamilyOf(run);
      if (!family || known.has(family)) return;
      known.set(family, (await loadFamilyAvailability(db, appId, [family], now)).get(family) === true);
    },
    available: (family: string): boolean => known.get(family) === true,
  };
}
const RUN_COLUMNS = { runFamily: true, runModel: true, runTier: true, runEffort: true } as const;

/**
 * cor:agt:060:04 — what a worker can run as now: its binding's family while
 * bound — a quiet binding included, so a host family never replaces it — and
 * otherwise any family a live host can launch it as.
 */
export function familiesOf(w: { bound: boolean; bindingFamily: string | null; launchableFamilies: string[] }): string[] {
  const values = w.bound ? [w.bindingFamily] : w.launchableFamilies;
  return [...new Set(values.map(normalizeFamily).filter((f): f is string => f !== null))];
}

/**
 * May the matcher assign to this worker at all? #3815 (cor:agt:060:05/:06, ruling 0265 V16-V19): a bound worker
 * whose session is open and inside any hard expiry, however quiet: silence is not abandonment (#1114), and
 * liveness neither gates nor orders matching. A bound worker whose only session is past its hard expiry is not
 * matched (that promise ended it; the reaper has not yet written it down). An unbound worker always here, since
 * free for work then requires a family a live host can launch it as (#1709, T6). Never one waiting on a session
 * end. The assignment reaches a bound worker through its open session by the ordinary assignment notice; a host
 * start is issued only for a worker with no open session (`needsHostStart`).
 */
export function matchable(w: { bound: boolean; live: boolean; openSession?: boolean; endingSession?: boolean; usesTasks?: boolean }): boolean {
  if (w.usesTasks === false || w.endingSession) return false;
  if (w.bound) return w.live || (w.openSession ?? false);
  return MATCH_UNBOUND_LAUNCHABLE;
}

/** #3815 V16: a host start (cor:agt:070:08) only for a matched worker with NO open session; never over a quiet one (#3818). */
export function needsHostStart(w: { bound: boolean; live: boolean }): boolean {
  return !w.bound && !w.live;
}

/** #1709: the workers of `ids` waiting on a session end (see the file header). */
async function loadEndingSession(db: Db, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT w.id FROM workers w WHERE w.id IN (${Prisma.join(ids)}) AND ${PENDING_SESSION_END_SQL(Prisma.sql`w.id`)}`;
  return new Set(rows.map((r) => r.id));
}

/**
 * Has the worker room for another task from the matcher? Fewer open tasks than its Agent's limit (from 1), and none
 * of them a task that ends its session when it finishes. Pure.
 */
export function underOpenTaskLimit(w: { openTaskCount: number; openTaskLimit?: number; holdsSessionEndingTask?: boolean }): boolean {
  return !w.holdsSessionEndingTask && w.openTaskCount < (w.openTaskLimit ?? 1);
}

/**
 * Review F2 (Andi): a task that ends its assignee's session when it finishes (`closeSessionWhenDone`) never shares a
 * worker through the matcher. Outside a SHORT_LIVED Agent the session end is requested when THAT task finishes,
 * whatever else the worker still holds (`requestSessionEnd`), so pairing it with other work would end that work's
 * session. Two halves: a worker that holds such a task has no room (`underOpenTaskLimit`), and to such a task every
 * worker's limit is 1, which is this view. Pure; every other task sees the worker as loaded. Conservative for a
 * SHORT_LIVED Agent, whose workers do not read the flag. An assigner can still make the pairing by hand (a direct
 * assignment, or setting the flag on an assigned task); that was so before the limit existed.
 */
export function soloIfSessionEnding<W extends Pick<WorkerWorkState, 'openTaskCount' | 'openTaskLimit' | 'freeFamilies' | 'free' | 'freeApartFromFamily'>>(
  w: W, task: { closeSessionWhenDone?: boolean | null },
): W {
  if (!task.closeSessionWhenDone || w.openTaskCount === 0) return w;
  return { ...w, openTaskLimit: 1, freeFamilies: [], free: false, freeApartFromFamily: false };
}

/** cor:agt:060:05 over one worker's inputs. Pure. With no `openTaskLimit` the limit is 1: any open task occupies it. */
export function freeFamiliesOf(w: {
  retired: boolean;
  openTaskCount: number;
  openTaskLimit?: number;
  holdsSessionEndingTask?: boolean;
  families: string[];
  availability: WorkerAvailabilityView;
}): string[] {
  if (w.retired || !underOpenTaskLimit(w) || w.availability.ownInEffect) return [];
  return w.families.filter((f) => w.availability.familyAvailable.get(f) === true);
}

/** The latest assignment event naming each worker (cor:agt:060:06's "assigned least recently"). */
async function loadLastAssignedAt(db: Db, appId: string, workerIds: string[]): Promise<Map<string, Date>> {
  if (workerIds.length === 0) return new Map();
  const rows = await db.agentTeamEvent.groupBy({
    by: ['subjectWorkerId'],
    where: { appId, subjectWorkerId: { in: workerIds }, type: { in: [...ASSIGNED_EVENT_TYPES] } },
    _max: { createdAt: true },
  });
  return new Map(rows.filter((r) => r.subjectWorkerId && r._max.createdAt).map((r) => [r.subjectWorkerId as string, r._max.createdAt as Date]));
}

/** The role, `usesTasks` and open-task limit of the agent each worker's newest open session was bound under (#2458). */
async function loadOpenSessionPlacements(db: Db, workerIds: string[]): Promise<Map<string, { role: string; usesTasks: boolean; openTaskLimit: number }>> {
  const rows = await db.$queryRaw<{ id: string; role: string; usesTasks: boolean; openTaskLimit: number }[]>`
    SELECT w.id, os.role AS role, a.uses_tasks AS "usesTasks", a.open_task_limit AS "openTaskLimit" FROM workers w
    ${OPEN_SESSION_PLACEMENT_JOIN}
    JOIN agents a ON a.id = os.agent_id
    WHERE w.id = ANY(${workerIds}::text[]) AND os.agent_id IS NOT NULL`;
  return new Map(rows.map((r) => [r.id, { role: r.role, usesTasks: r.usesTasks, openTaskLimit: r.openTaskLimit }]));
}

/**
 * The work state of every worker of one App that is not retired, at `now`.
 * One query per kind of input, never one per worker.
 */
export async function loadWorkerWorkStates(db: Db, appId: string, now: Date, opts?: { bySession?: boolean; retiredOnly?: boolean }): Promise<WorkerWorkState[]> {
  const workers = await db.worker.findMany({
    // #3816: `retiredOnly` loads the RETIRED workers instead, only so a failed match can name every reason they were skipped.
    where: { appId, retiredAt: opts?.retiredOnly ? { not: null } : null },
    select: {
      id: true, appId: true, name: true, slug: true, role: true, lastUsedFamily: true, lastUsedModel: true, lastUsedEffort: true,
      agent: { select: { usesTasks: true, lifecycle: true, openTaskLimit: true } },
    },
    orderBy: { id: 'asc' },
  });
  if (workers.length === 0) return [];
  const ids = workers.map((w) => w.id);
  // #2458: a worker with an open session is matched on that session's agent and role, not the live worker row.
  // Only the matcher asks (`bySession`): a manager-facing read, the roster, shows the live row (cor:dmo:050:11).
  // The open-task limit is the session Agent's for EVERY caller (review F1): only role and usesTasks stay matcher-only.
  const sessionPlaced = await loadOpenSessionPlacements(db, ids);
  const placed = opts?.bySession ? sessionPlaced : new Map<string, { role: string; usesTasks: boolean; openTaskLimit: number }>();
  const [activity, launchableAll, open, sessionEnding, lastAssigned, ending] = await Promise.all([
    loadAppWorkerActivity({ db } as unknown as Context, appId, { now }),
    loadLaunchable(db, { appId }, now),
    db.agentTask.groupBy({
      by: ['assigneeWorkerId'],
      where: { appId, assigneeWorkerId: { in: ids }, status: { in: OPEN_STATUSES } },
      _count: { _all: true },
    }),
    db.agentTask.groupBy({
      by: ['assigneeWorkerId'],
      where: { appId, assigneeWorkerId: { in: ids }, status: { in: OPEN_STATUSES }, closeSessionWhenDone: true },
      _count: { _all: true },
    }),
    loadLastAssignedAt(db, appId, ids),
    loadEndingSession(db, ids),
  ]);
  const openBy = new Map(open.map((o) => [o.assigneeWorkerId as string, o._count._all]));
  const sessionEndingBy = new Set(sessionEnding.map((o) => o.assigneeWorkerId as string));
  const partial = workers.map((w) => {
    const a = activity.get(w.id);
    const bound = a?.bound ?? false;
    const live = a?.hasLiveSession ?? false;
    const openSession = a?.holdsOpenSession ?? false;
    const bindingFamily = bound ? a?.bindingFamily ?? null : null;
    const launchableFamilies = launchableAll.families.get(w.id) ?? [];
    // #4291: unbound, the worker runs as its record says; the host's statement stands in for an empty record only.
    const lastUsed = workerRunRecordOf(w);
    const unbound = unboundRunView(lastUsed, launchableFamilies, launchableAll.models.get(w.id) ?? []);
    return {
      ...w, lastUsed, role: placed.get(w.id)?.role ?? w.role, usesTasks: placed.get(w.id)?.usesTasks ?? w.agent.usesTasks,
      openTaskLimit: sessionPlaced.get(w.id)?.openTaskLimit ?? w.agent.openTaskLimit, holdsSessionEndingTask: sessionEndingBy.has(w.id), bound, live, openSession, bindingFamily,
      bindingModel: bound ? a?.bindingModel ?? null : null,
      modelReportedAt: bound ? a?.modelReportedAt ?? null : null,
      launchableFamilies, assignedModels: bound ? [] : unbound.models, lastActiveAt: a?.lastActiveAt ?? null, endingSession: ending.has(w.id),
      families: familiesOf({ bound, bindingFamily, launchableFamilies: unbound.families }),
      launchSets: !bound && w.agent.lifecycle === 'SHORT_LIVED' && launchableFamilies.length > 0,
    };
  });
  const avail = await loadAvailabilityByFamily(db, partial.map((w) => ({ id: w.id, appId, families: w.families })), now);
  return partial.map((w) => {
    const availability = avail.get(w.id) as WorkerAvailabilityView;
    const openTaskCount = openBy.get(w.id) ?? 0;
    const room = { openTaskCount, openTaskLimit: w.openTaskLimit, holdsSessionEndingTask: w.holdsSessionEndingTask };
    const freeFamilies = freeFamiliesOf({ retired: false, ...room, families: w.families, availability });
    return {
      ...w, availability, openTaskCount, freeFamilies, free: freeFamilies.length > 0,
      freeApartFromFamily: underOpenTaskLimit(room) && !availability.ownInEffect,
      lastAssignedAt: lastAssigned.get(w.id) ?? null,
    };
  });
}

/**
 * Inside the assignment's transaction, after the worker lock: is the worker
 * still free for work as `family`? Re-reads every input on the transaction
 * client, so a run that waited on the lock sees what the first run committed.
 */
async function stillFreeAs(
  tx: Prisma.TransactionClient, appId: string, workerId: string, family: string, now: Date, req: Requirements, anchor: number,
  /** #4291: the task's own run settings, read with its requirements under the locks. */
  run: TaskRunSettings | null = null,
  /** Review F2: the task ends its assignee's session when it finishes, read with its requirements under the locks. */
  sessionEnding = false,
): Promise<Combination | null> {
  // The owning Agent row fences usesTasks and the open-task limit against updateAgent, before the
  // Worker row. No session/worker lock upgrades and no inherited setting.
  // #2458: a worker with an open session is matched on that session's agent and role (it finishes under them); the
  // placement is stable here because a bind and changeWorkerAgent both take this assignment lock.
  const [owner] = await tx.$queryRaw<{ id: string; usesTasks: boolean; openTaskLimit: number; role: string | null; liveAgentId: string; lifecycle: string }[]>`
    SELECT a.id, a.uses_tasks AS "usesTasks", a.open_task_limit AS "openTaskLimit", COALESCE(os.role, w.role) AS role, w.agent_id AS "liveAgentId", a.lifecycle::text AS lifecycle FROM workers w
    ${OPEN_SESSION_PLACEMENT_JOIN}
    JOIN agents a ON a.id = COALESCE(os.agent_id, w.agent_id)
    WHERE w.id = ${workerId} FOR SHARE OF a`;
  if (!owner?.usesTasks) return null;
  if (req.teamWorkerId && !(await matchingTeamPool(tx, appId, req.teamWorkerId)).has(workerId)) return null;
  const [w] = await tx.$queryRaw<{ appId: string; retiredAt: Date | null; agentId: string; lastUsedFamily: string | null; lastUsedModel: string | null; lastUsedEffort: string | null }[]>`
    SELECT app_id AS "appId", retired_at AS "retiredAt", agent_id AS "agentId",
           last_used_family AS "lastUsedFamily", last_used_model AS "lastUsedModel", last_used_effort::text AS "lastUsedEffort"
    FROM workers WHERE id = ${workerId} FOR SHARE`;
  if (!w || w.appId !== appId || w.retiredAt) return null;
  if (w.agentId !== owner.liveAgentId || eligibleFamily(req, { id: workerId, role: owner.role, freeFamilies: [family] }) === null) return null;
  // Bind/backfill take Worker before Session; end/refresh only need Session. Holding
  // existing session rows prevents a family refresh after the deciding read;
  // a new bind needs the held Worker row first.
  await tx.$queryRaw`SELECT id FROM sessions WHERE worker_id = ${workerId} AND ended_at IS NULL AND deleted_at IS NULL ORDER BY id FOR SHARE`;
  const held = await tx.agentTask.findMany({
    where: { assigneeWorkerId: workerId, status: { in: OPEN_STATUSES } }, select: { closeSessionWhenDone: true },
  });
  const openTaskCount = held.length;
  // The hard bound, on the tasks read under the worker lock and the limit read on the Agent row held above: a pass's
  // stale snapshot never puts a worker past its Agent's limit (1 by default: any open task refuses). Review F2: a
  // session-ending task never shares a worker, whichever of the two was assigned first.
  const room = soloIfSessionEnding(
    { openTaskCount, openTaskLimit: owner.openTaskLimit, holdsSessionEndingTask: held.some((t) => t.closeSessionWhenDone), freeFamilies: [], free: false, freeApartFromFamily: false },
    { closeSessionWhenDone: sessionEnding },
  );
  if (!underOpenTaskLimit(room)) return null;
  const decidedAt = afterWaits(now, anchor);
  const activity = (await loadWorkersActivity({ db: tx } as unknown as Context, [workerId], decidedAt)).get(workerId);
  const bound = activity?.bound ?? false;
  const endingSession = (await loadEndingSession(tx, [workerId])).has(workerId);
  if (!matchable({ bound, live: activity?.hasLiveSession ?? false, openSession: activity?.holdsOpenSession ?? false, endingSession })) return null;
  // #2252 D1: the hard bound, judged on the model read AFTER the session-row locks above, so a refresh that held a
  // session row while this waited is seen (an unbound worker's is its assignments', read below). The preference order is
  // the pass's snapshot.
  const launchableNow = bound ? null : await loadLaunchable(tx, { workerIds: [workerId] }, decidedAt);
  // #4291: unbound, the worker runs as its record says (read on the row held FOR SHARE above; a bind or a report that
  // writes it takes that row FOR UPDATE, so it is ordered with this decision). For a short-lived one a live host can
  // launch, the task's own settings are what the launch applies (`launchOverride`), re-decided here as the pass decided.
  const launchableFamilies = launchableNow?.families.get(workerId) ?? [];
  const unbound = unboundRunView(workerRunRecordOf(w), launchableFamilies, launchableNow?.models.get(workerId) ?? []);
  const override = !bound && owner.lifecycle === 'SHORT_LIVED' && launchableFamilies.length > 0 ? launchOverride(run, unbound.families) : null;
  const tier = workerTier({ bound, bindingModel: activity?.bindingModel ?? null, assignedModels: unbound.models, ...(override && override.tier !== undefined ? { launchTier: override.tier } : {}) });
  if (!tierAllowed(req, tier)) return null;
  // #2831 S2: groups are live, so they are read here, after the same locks, never from the pass's snapshot.
  if ((req.modelGroupIn || req.modelGroupNotIn) && !modelGroupsAllowed(req, bound ? activity?.bindingModel ?? null : null, await loadAppModelGroups(tx, appId))) return null;
  const families = override?.family ? [override.family] : familiesOf({ bound, bindingFamily: activity?.bindingFamily ?? null, launchableFamilies: unbound.families });
  if (!families.includes(family)) return null;
  const availability = (await loadAvailabilityByFamily(tx, [{ id: workerId, appId, families: [family] }], decidedAt)).get(workerId) as WorkerAvailabilityView;
  if (freeFamiliesOf({ retired: false, openTaskCount, openTaskLimit: room.openTaskLimit, holdsSessionEndingTask: room.holdsSessionEndingTask, families: [family], availability }).length === 0) return null;
  // #3825 (V44): the chosen worker's own combination, judged on the same rows as the decision above.
  return { family, tier, role: owner.role };
}

// ── Assigning ─────────────────────────────────────────────────────────────

type QueuedTask = {
  id: string; appId: string; requirements: Prisma.JsonValue | null; closeSessionWhenDone: boolean; createdByWorkerId?: string | null;
  /** #4291: the task's own run settings (set at creation, never edited). */
  runFamily?: string | null; runModel?: string | null; runTier?: string | null; runEffort?: string | null;
};

/** Why one attempt did not assign. */
type AttemptOutcome = 'assigned' | 'task-gone' | 'worker-not-free';

/** Test seam: runs after the worker lock and re-check, before the guarded update. */
export type MatcherHooks = { afterWorkerCheck?: (args: { taskId: string; workerId: string }) => Promise<void> };

async function tryAssign(
  db: PrismaClient,
  task: QueuedTask,
  workerId: string,
  family: string,
  now: Date,
  hooks: MatcherHooks,
  /** The monotonic half of `now`'s sample (`anchorNow`), from the pass; by default taken here, beside a fresh `now`. */
  anchor: number = anchorNow(),
  matchNow = false,
  /** #3246: the recovery sweep's claim, or none for the create-time attempt; a match-now write lands only while its
   *  claim state is the one this attempt began with (the sweep's claim, or still unclaimed). */
  claim?: Date,
  /** #3825: set to the database time of the re-read that found the worker not free, taken inside the transaction. */
  readAt?: { at?: DbInstant },
): Promise<AttemptOutcome> {
  return db.$transaction(tx => tryAssignInTx(tx, task, workerId, family, now, hooks, anchor, matchNow, claim, readAt));
}

/** Shared deciding write. A batch caller already holds every candidate worker lock before its task rows. */
async function tryAssignInTx(
  tx: Prisma.TransactionClient, task: QueuedTask, workerId: string, family: string, now: Date,
  hooks: MatcherHooks, anchor: number, matchNow: boolean, claim?: Date, readAt?: { at?: DbInstant },
): Promise<AttemptOutcome> {
  await lockAuthorityAnchors(tx, [{ kind: 'app', id: task.appId }], 'shared');
  const app = await tx.app.findUnique({ where: { id: task.appId }, select: { deletedAt: true, uninstalledAt: true } });
  if (!app || app.deletedAt || app.uninstalledAt) return 'task-gone';
  // #2022: the App's stop fence, shared, then the authoritative stop check: a signal set after the candidates were
  // loaded is seen here, or waits for this assignment (src/lib/stopSignals/state.ts, the lock order).
  await lockStopFence(tx, task.appId, 'shared');
  // Same graph-before-worker order as requirement writers; team membership cannot move under the deciding read.
  await lockTaskGraph(tx, task.appId, 'shared');
  await lockAppReportsTo(tx, task.appId, 'shared');
  // The per-worker lock (src/lib/agentTasks/workerLock.ts).
  await lockWorkersForAssignment(tx, [workerId]);
  const currentTask = await tx.agentTask.findUnique({ where: { id: task.id }, select: { requirements: true, closeSessionWhenDone: true, ...RUN_COLUMNS } });
  if (!currentTask) return 'task-gone';
  const chosen = await stillFreeAs(tx, task.appId, workerId, family, now, parseRequirements(currentTask.requirements), anchor, taskRunSettingsOf(currentTask), currentTask.closeSessionWhenDone);
  // #3825: the failure's stamp is taken HERE, under the worker lock right after the re-read that found nobody free, so no
  // success for this worker can commit between that read and the stamp (George's post-attempt gap).
  if (!chosen) { if (readAt) readAt.at = await decisionClock(tx); return 'worker-not-free'; }
  const creator = task.createdByWorkerId ?? null;
  // Decided at the moment after the waits (Xan #2166 LOCAL-1), not the pass's start.
  const covering = await coveringSignals(tx, task.appId, creator && creator !== workerId ? [workerId, creator] : [workerId], afterWaits(now, anchor));
  if (covering.has(workerId)) { if (readAt) readAt.at = await decisionClock(tx); return 'worker-not-free'; }
  // R71: a task its creator made under a pause or halt waits while that still covers the creator.
  if (creator && timeStoppedWorkers(covering).has(creator)) return 'task-gone';
  await hooks.afterWorkerCheck?.({ taskId: task.id, workerId });
  const n = await tx.agentTask.updateMany({
    where: { id: task.id, appId: task.appId, status: 'pending', blocked: false, assigneeWorkerId: null, assigneeUserId: null,
      matchPending: matchNow, matchFailedAt: null, ...(matchNow ? { matchClaimedAt: claim ?? null } : {}),
      requirements: { equals: currentTask.requirements ?? Prisma.AnyNull },
      // Review F2 delta (Andi): the flag `stillFreeAs` judged is the flag the task still carries. The worker lock cannot
      // fence an edit to an unassigned task, so an edit that lands after the deciding read loses this write (count 0),
      // and the next pass judges the task as it now is.
      closeSessionWhenDone: currentTask.closeSessionWhenDone },
    data: {
      assigneeWorkerId: workerId,
      matchPending: false, matchFailedAt: null, matchFailedReason: null,
      assignedAt: now, assignedBy: null, assignedByWorkerId: null, assignedByAgentId: null,
      updatedBy: null, updatedByWorkerId: null, updatedByAgentId: null,
    },
  });
  if (n.count === 0) return 'task-gone';
  // #3825 (cor:agt:060:13, V37/V44): a decided match counts against the chosen worker's combination AND each one the requirements named, recorded with the assignment it belongs to: a lost claim (count 0, above)
  // records nothing, and a rollback takes the record with it.
  await recordMatchOutcome(tx, task.appId, parseRequirements(currentTask.requirements), 'MATCHED', null, null, [chosen]);
  // #3825: an assignment moves the pass's state too; its time is read here, in the transaction, under the worker lock.
  if (readAt) readAt.at = await decisionClock(tx);
  await appendTaskEvent(tx, {
    appId: task.appId, taskId: task.id, actor: PLATFORM_ACTOR, createdAt: now,
    event: { type: 'assignment.matched', assignee: { workerId }, family, closeSessionWhenDone: task.closeSessionWhenDone },
  });
  return 'assigned';
}

export type MatchResult = { taskId: string; workerId: string; family: string };

/**
 * Match one App's queued tasks, oldest first, each to the least recently
 * assigned eligible worker free for work. Returns what it assigned.
 *
 * The WHOLE queue, a page at a time in stable (createdAt, id) order (#1723
 * review, Diego P2-1): a first page of tasks nobody free can take must not
 * hide a later task someone can. It stops early only when every candidate is
 * spent, and the spent set carries across pages.
 */
async function matchApp(db: PrismaClient, appId: string, now: Date, hooks: MatcherHooks, anchor: number): Promise<MatchResult[]> {
  const out: MatchResult[] = [];
  let candidates: WorkerWorkState[] | null = null;
  let groups: EffectiveModelGroup[] = [];
  let covering: Map<string, StopSignal[]> | null = null;
  const spent = new Set<string>();
  // #3825: combinations already recorded as failing in this pass (cleared by an assignment), so a long queue of one shape
  // writes its row once, not once per task. The sweep has no per-candidate reason: nobody free is the coarse one.
  const failedKeys = new Set<string>();
  // #3825: when a failure was DECIDED. The candidate snapshot is when the pass looked; a candidate this pass spent (an
  // assignment, or a re-read that found it taken) changed that state at its in-transaction time (`spentAt`). A task's
  // failure is stamped with the latest of the snapshot, its own attempts' re-read, and the spent time of the candidates
  // ELIGIBLE for it: state it never depended on (another role's worker) does not make its judgment newer (Anne, 94656).
  let snapshotAt: DbInstant | null = null;
  const spentAt = new Map<string, DbInstant>();
  // #4291: the App's availability of each family a queued task's run settings name, for `launchedAs`.
  const runFamilies = familyAvailabilityCache(db, appId, now);
  const recordSweepFailure = async (task: QueuedTask, req: Requirements, team: Set<string> | null, own?: DbInstant) => {
    const run = taskRunSettingsOf(task);
    const key = JSON.stringify(combinationsOf(req));
    if (failedKeys.has(key)) return;
    failedKeys.add(key);
    let at: DbInstant | null = own ?? snapshotAt;
    for (const w of candidates ?? []) {
      const t = spentAt.get(w.id);
      if (t && (!at || t > at) && !(team && !team.has(w.id)) && eligibleFor(req, launchedAs(w, run, runFamilies.available), groups)) at = t;
    }
    await recordFailure(db, appId, task.requirements, req.invalid ? 'REQUIREMENTS_EXCLUDED' : 'NOBODY_FREE', at);
  };
  let after: { priority: number; createdAt: Date; id: string } | null = null;
  for (;;) {
    const page: (QueuedTask & { priority: number; createdAt: Date })[] = await db.agentTask.findMany({
      where: {
        appId, status: 'pending', blocked: false, assigneeWorkerId: null, assigneeUserId: null, matchPending: false, matchFailedAt: null,
        ...(after
          ? { OR: [{ priority: { gt: after.priority } }, { priority: after.priority, createdAt: { gt: after.createdAt } }, { priority: after.priority, createdAt: after.createdAt, id: { gt: after.id } }] }
          : {}),
      },
      select: { id: true, appId: true, requirements: true, closeSessionWhenDone: true, priority: true, createdAt: true, createdByWorkerId: true, ...RUN_COLUMNS },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: QUEUE_PAGE,
    });
    if (page.length === 0) break;
    const last = page[page.length - 1];
    after = { priority: last.priority, createdAt: last.createdAt, id: last.id };
    if (candidates === null) {
      // #2022 (cor:agt:090:03): a worker a live stop signal covers is skipped, at every level; tryAssign re-checks.
      snapshotAt = await decisionClock(db);
      covering = await coveringSignals(db, appId, null, now);
      groups = await loadAppModelGroups(db, appId);
      // #2252 D1: cheapest known tier first, unknown last, then least recently assigned (a snapshot, see `stillFreeAs`).
      // #4291: a worker a launch sets up stays a candidate while only its record's family keeps it from being free: a
      // task that names another family may still take it (`launchedAs`). For every other task it is not free.
      candidates = (await loadWorkerWorkStates(db, appId, now, { bySession: true }))
        .filter((w) => (w.free || (w.launchSets && w.freeApartFromFamily)) && matchable(w) && !covering!.has(w.id))
        .sort((a, b) => tierPreference(workerTier(a)) - tierPreference(workerTier(b)) || compareRank(a, b));
    }
    for (const task of page) {
      // R71: not matched while its creator is under a pause or halt (and so no decision, no outcome: George P2-1).
      if (task.createdByWorkerId && timeStoppedWorkers(covering!).has(task.createdByWorkerId)) continue;
      const req = parseRequirements(task.requirements);
      const team = req.teamWorkerId ? await matchingTeamPool(db, appId, req.teamWorkerId) : null;
      if (spent.size === candidates.length) {
        // #3825: nobody is left free: a decided no-worker outcome for this task, and for every later one on every
        // later page (the loop keeps paging; no attempt is made), so a combination only a later page names is recorded.
        await recordSweepFailure(task, req, team);
        continue;
      }
      let decided = false;
      const lastRead: { at?: DbInstant } = {};
      // #4291: each candidate as THIS task's launch would run it; a task that names no setting sees the snapshot as it is.
      const run = taskRunSettingsOf(task);
      await runFamilies.ensure(run);
      // Review F2: to a session-ending task, a worker that holds any open task has no room.
      const seen = task.closeSessionWhenDone ? candidates.map((w) => soloIfSessionEnding(w, task)) : candidates;
      const viewed = run
        ? seen.map((w) => launchedAs(w, run, runFamilies.available)).sort((a, b) => tierPreference(workerTier(a)) - tierPreference(workerTier(b)) || compareRank(a, b))
        : seen;
      for (const w of viewed) {
        if (spent.has(w.id) || (team && !team.has(w.id))) continue;
        const family = eligibleFor(req, w, groups);
        if (!family) continue;
        const outcome = await tryAssign(db, task, w.id, family, now, hooks, anchor, false, undefined, lastRead);
        // The candidate's state changed at the in-transaction time its attempt reported, never at a clock read after it.
        if (outcome !== 'task-gone' && lastRead.at) spentAt.set(w.id, lastRead.at);
        if (outcome === 'assigned') { decided = true; failedKeys.clear(); }
        // Assigned, or no longer free: either way this worker is spent for this run.
        if (outcome !== 'task-gone') spent.add(w.id);
        if (outcome === 'assigned') {
          out.push({ taskId: task.id, workerId: w.id, family });
          // #1709 (cor:agt:070:08): a matched worker with no open session is started through its host; #3815 V16:
          // one with an open session, quiet or live, is reached through it by the assignment notice, never launched over.
          if (needsHostStart(w)) await launchForAssignment(db, { appId, taskId: task.id, workerId: w.id, family }, now, anchor);
        }
        if (outcome !== 'worker-not-free') { decided = true; break; }
      }
      // #3825: every free candidate was tried or skipped and none took it: a decided no-worker outcome. A task that
      // left the queue under the attempt ('task-gone') is no decision.
      if (!decided) await recordSweepFailure(task, req, team, lastRead.at);
    }
    if (page.length < QUEUE_PAGE) break;
  }
  return out;
}

/**
 * Run the matcher (cor:agt:060:06): over one App, or every live, installed App
 * with a queued task. A failure in one App is logged and the others still run.
 */
export async function matchQueuedTasks(
  db: PrismaClient,
  now: Date,
  opts: { appId?: string; hooks?: MatcherHooks; /** `now`'s monotonic half (`anchorNow`); default: here. */ anchor?: number } = {},
): Promise<MatchResult[]> {
  const anchor = opts.anchor ?? anchorNow();
  const appIds = opts.appId
    ? [opts.appId]
    : (await db.agentTask.findMany({
        where: {
          status: 'pending', blocked: false, assigneeWorkerId: null, assigneeUserId: null, matchPending: false, matchFailedAt: null,
          app: { deletedAt: null, uninstalledAt: null },
        },
        select: { appId: true },
        distinct: ['appId'],
      })).map((r) => r.appId);
  // #2022: an App with an open stop hold is visited too, so a hold whose task left the queue is closed.
  const held = opts.appId ? [] : (await db.agentTaskStopHold.findMany({ where: { endedAt: null }, select: { appId: true }, distinct: ['appId'] })).map((r) => r.appId);
  const out: MatchResult[] = [];
  for (const appId of [...new Set([...appIds, ...held])]) {
    try {
      out.push(...(await matchApp(db, appId, now, opts.hooks ?? {}, anchor)));
      await recordStopHolds(db, appId, now);
    } catch (err) {
      console.error(`[task-matcher] matching App ${appId} failed:`, err);
    }
  }
  return out;
}

/**
 * #2022 (R68; Vera's receipt §5, the "decisive blocker") — after a matching pass, record for each queued task whether
 * stop signals are what keep it unassigned: its creator is under a `pause` or `halt` (R71), or at least one worker free
 * for work could take it and every such worker is covered by a live signal. An open hold is opened for each such task
 * and closed for every other (or one that left the queue). The couldn't-be-assigned clock (cor:agt:050:17) doesn't count
 * a hold's time; a task nobody could take for another reason keeps counting. Resolution: one matching pass.
 */
export async function recordStopHolds(db: PrismaClient, appId: string, now: Date): Promise<void> {
  const [{ n }] = await db.$queryRaw<{ n: bigint }[]>(Prisma.sql`
    SELECT (SELECT count(*) FROM team_stop_signals s WHERE s.app_id = ${appId} AND ${liveSql(now)})
         + (SELECT count(*) FROM agent_task_stop_holds h WHERE h.app_id = ${appId} AND h.ended_at IS NULL) AS n`);
  if (Number(n) === 0) return;
  const covering = await coveringSignals(db, appId, null, now);
  const timeStopped = timeStoppedWorkers(covering);
  const matchableNow = (await loadWorkerWorkStates(db, appId, now, { bySession: true })).filter((w) => matchable(w));
  const groups = await loadAppModelGroups(db, appId);
  const runFamilies = familyAvailabilityCache(db, appId, now);
  const decisive = new Set<string>();
  let after: { priority: number; createdAt: Date; id: string } | null = null;
  for (;;) {
    const page: { id: string; priority: number; createdAt: Date; requirements: Prisma.JsonValue | null; closeSessionWhenDone: boolean; createdByWorkerId: string | null; runFamily: string | null; runModel: string | null; runTier: string | null; runEffort: string | null }[] = await db.agentTask.findMany({
      where: {
        appId, status: 'pending', blocked: false, assigneeWorkerId: null, assigneeUserId: null, matchPending: false, matchFailedAt: null,
        ...(after ? { OR: [{ priority: { gt: after.priority } }, { priority: after.priority, createdAt: { gt: after.createdAt } }, { priority: after.priority, createdAt: after.createdAt, id: { gt: after.id } }] } : {}),
      },
      select: { id: true, priority: true, createdAt: true, requirements: true, closeSessionWhenDone: true, createdByWorkerId: true, ...RUN_COLUMNS },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: QUEUE_PAGE,
    });
    for (const t of page) {
      if (t.createdByWorkerId && timeStopped.has(t.createdByWorkerId)) { decisive.add(t.id); continue; }
      const req = parseRequirements(t.requirements);
      const team = req.teamWorkerId ? await matchingTeamPool(db, appId, req.teamWorkerId) : null;
      // #4291: free for work as this task's launch would run each worker.
      const run = taskRunSettingsOf(t);
      await runFamilies.ensure(run);
      const free = matchableNow.map((w) => launchedAs(soloIfSessionEnding(w, t), run, runFamilies.available)).filter((w) => w.free);
      const eligible = free.filter((w) => (!team || team.has(w.id)) && eligibleFor(req, w, groups) !== null);
      if (eligible.length > 0 && eligible.every((w) => covering.has(w.id))) decisive.add(t.id);
    }
    if (page.length < QUEUE_PAGE) break;
    const last = page[page.length - 1];
    after = { priority: last.priority, createdAt: last.createdAt, id: last.id };
  }
  const nowNaive = toNaiveUtc(now);
  const open = await db.agentTaskStopHold.findMany({ where: { appId, endedAt: null }, select: { id: true, taskId: true } });
  const toClose = open.filter((h) => !decisive.has(h.taskId)).map((h) => h.id);
  if (toClose.length) {
    await db.$executeRaw`UPDATE agent_task_stop_holds SET ended_at = ${nowNaive}::timestamp WHERE id IN (${Prisma.join(toClose)}) AND ended_at IS NULL`;
  }
  const have = new Set(open.map((h) => h.taskId));
  for (const taskId of decisive) {
    if (have.has(taskId)) continue;
    await db.$executeRaw`
      INSERT INTO agent_task_stop_holds (id, app_id, task_id, started_at) VALUES (${generateId()}, ${appId}, ${taskId}, ${nowNaive}::timestamp)
      ON CONFLICT (task_id) WHERE ended_at IS NULL DO NOTHING`;
  }
}

/**
 * The event-driven trigger (cor:agt:060:06 interim triggers, #1707): after a
 * task is created with no assignee, a task finishes or is cancelled, or an
 * availability record changes, match that App now rather than at the next
 * sweep. Runs after the triggering write has committed, and never fails it:
 * an error is logged, and the sweep retries within a minute.
 * `DISABLE_TASK_MATCHER=true` turns it off with the loop.
 */
export async function matchAfterChange(db: PrismaClient, appId: string): Promise<void> {
  if (process.env.DISABLE_TASK_MATCHER === 'true') return;
  try {
    await matchQueuedTasks(db, new Date(), { appId, anchor: anchorNow() });
  } catch (err) {
    console.error('[task-matcher] triggered run failed:', err);
  }
}

/** Test seam only: one assignment attempt, so a test can hold two against each other. */
export const __matcherTesting = { tryAssign, setQueuePage: (n: number) => { QUEUE_PAGE = n; } };

/** Closed spellings proposed in #2829; matching metadata, never authority. */
export type MatchFailureReason = 'NO_ROLE' | 'REQUIREMENTS_EXCLUDED' | 'NOBODY_FREE' | 'STOP_SIGNAL' | 'TEAM_POOL_EMPTY';

/**
 * #3816 (V21, hrn:node:hadronmemory.com:hadron-dev-team-shared:decisions:2026-11-10-vera-rulings-matching-reach): the closed,
 * ADDITIVE set of reasons a candidate was skipped, one value per exclusion condition the matcher applies, in the declared
 * order that V23 makes the order of a candidate's reasons. Values are added, never renamed. `STOP_SIGNAL` names
 * a matcher condition V21's list lacks: a worker covered by a stop signal is not assigned. There is deliberately NO value for
 * "bound and quiet" (V21: #3815 removes that exclusion, the #3816 gate says to omit it), so until #3815 lands such a worker,
 * which the matcher still skips, is not listed. `NO_LONGER_FREE` (#3855, V59) is the one value `skipReasonsOf` never returns: a candidate the
 * snapshot found free that the final assignment check then refused (a lost race) carries it alone, captured at the assign outcome in
 * `chooseMatchNow`. It names no underlying condition: the final check answers only free or not free.
 */
export const MATCH_SKIP_REASONS = [
  'RETIRED', 'USES_NO_TASKS', 'ENDING_SESSION', 'HOLDS_TASK', 'UNAVAILABLE', 'FAMILY_UNAVAILABLE', 'STALLED', 'NO_FAMILY', 'NOT_HELD',
  'FAMILY_EXCLUDED', 'NAME_EXCLUDED', 'TIER_BELOW_MINIMUM', 'TIER_UNKNOWN', 'MODEL_GROUP_MISMATCH', 'STOP_SIGNAL', 'NO_LONGER_FREE',
] as const;
export type MatchSkipReason = typeof MATCH_SKIP_REASONS[number];
/** One candidate a failed match skipped and every reason, in {@link MATCH_SKIP_REASONS} order. Returned in the match answer, never stored (V22). */
export type SkippedCandidate = { workerId: string; name: string; reasons: MatchSkipReason[] };

/** Pure: every reason one worker was not taken for these requirements (V23). Empty = nothing excluded it. */
export function skipReasonsOf(
  req: Requirements, w: WorkerWorkState, groups: EffectiveModelGroup[], stopCovered: boolean,
): MatchSkipReason[] {
  const out = new Set<MatchSkipReason>();
  if (!w.usesTasks) out.add('USES_NO_TASKS');
  if (w.endingSession) out.add('ENDING_SESSION');
  // At its Agent's open-task limit (1 by default, so any open task); a worker with room is not skipped for the tasks it holds.
  if (!underOpenTaskLimit(w)) out.add('HOLDS_TASK');
  if (w.availability.ownInEffect) out.add(w.availability.own?.reason === 'stalled' ? 'STALLED' : 'UNAVAILABLE');
  // Independent of the own record: a worker with both carries both (V23).
  if (w.families.length > 0 && w.families.every((f) => w.availability.familyAvailable.get(f) !== true)) out.add('FAMILY_UNAVAILABLE');
  if (w.families.length === 0) out.add('NO_FAMILY');
  if (!w.bound && !w.live && !MATCH_UNBOUND_LAUNCHABLE) out.add('NOT_HELD');
  if (w.families.length > 0 && !w.families.map(normalizeFamily).some((f) => f !== null && familyAllowed(req, f)) && !req.invalid) out.add('FAMILY_EXCLUDED');
  if (req.excludeWorkerIds?.includes(w.id)) out.add('NAME_EXCLUDED');
  const tier = workerTier(w);
  if (!tierAllowed(req, tier)) out.add(tier === null ? 'TIER_UNKNOWN' : 'TIER_BELOW_MINIMUM');
  if (!modelGroupsAllowed(req, w.bound ? w.bindingModel : null, groups)) out.add('MODEL_GROUP_MISMATCH');
  if (stopCovered) out.add('STOP_SIGNAL');
  return MATCH_SKIP_REASONS.filter((r) => out.has(r));
}

/**
 * One reserved task only. Reservation is inserted with create, before commit: automatic event/sweep runs cannot
 * take it between create and this attempt or between a failed attempt and recording the failure. Assignment uses
 * the same worker lock and final gates as the automatic matcher. A manual assignment/cancel racing the attempt
 * wins its guarded write; a failure is recorded only while the task is still reserved, pending and unassigned.
 */
export async function matchTaskNow(db: PrismaClient, taskId: string, now: Date, claim?: Date): Promise<SkippedCandidate[] | null> {
  const anchor = anchorNow();
  const task = await db.agentTask.findUniqueOrThrow({ where: { id: taskId } });
  if (!task.matchPending || task.status !== 'pending' || task.assigneeWorkerId || task.assigneeUserId) return null;
  // #3246: the recovery sweep passes the claim it wrote; the create-time attempt passes none and so holds the
  // UNCLAIMED state. An attempt whose claim state moved (a sweep took the task from the create-time attempt, or a later
  // sweep reclaimed it from a slow or dead one) neither starts nor writes: the current claimant is the one attempt.
  if ((task.matchClaimedAt?.getTime() ?? null) !== (claim?.getTime() ?? null)) return null;
  // #3825: a failure is stamped with when it was DECIDED, i.e. the last read that informed it: the start (the snapshot
  // judgment), or, once an assignment attempt ran (it re-reads under the worker lock, after any wait), the in-transaction
  // moment right after that re-read (under the worker lock). A success another attempt committed in between is then ordered by the record's own guard.
  let decidedAt = await decisionClock(db);
  const outcome = await chooseMatchNow(db, task, now, async (workerId, family) => {
    const readAt: { at?: DbInstant } = {};
    const attempt = await tryAssign(db, task, workerId, family, now, {}, anchor, true, claim, readAt);
    if (readAt.at) decidedAt = readAt.at;
    return attempt;
  }, undefined, undefined, true);
  if ('workerId' in outcome) {
    if (outcome.needsHostStart) await launchForAssignment(db, { appId: task.appId, taskId, workerId: outcome.workerId, family: outcome.family }, now, anchor);
    return null;
  }
  const { reason, skipped } = outcome;
  const marked = await db.agentTask.updateMany({ where: { id: taskId, matchPending: true, status: 'pending', assigneeWorkerId: null, assigneeUserId: null,
    matchClaimedAt: claim ?? null },
    data: { matchPending: false, matchFailedAt: new Date(), matchFailedReason: reason } });
  // A concurrent assignment, cancel or claim change won the guarded write: this attempt recorded no failure, so it describes none.
  if (marked.count !== 1) return null;
  // #3825: the failure is a decided outcome only while this attempt still owned the reservation (the guarded write above).
  await recordFailure(db, task.appId, task.requirements, reason, decidedAt);
  // #3816 (V22): the candidates go back in the answer only; the stored mark keeps its coarse reason.
  return skipped ?? [];
}

/** #3825: record a no-worker outcome; a failure to record never fails or retries the match (logged). */
async function recordFailure(db: Db, appId: string, requirements: Prisma.JsonValue | null, reason: MatchFailureReason, decidedAt: DbInstant | null = null): Promise<void> {
  try {
    await recordMatchOutcome(db, appId, parseRequirements(requirements), 'NO_WORKER', reason, decidedAt);
  } catch (err) {
    console.error('[task-matcher] recording a match outcome failed:', err);
  }
}

/**
 * #3246 (cor:agt:060:10, "A crash before the one attempt", ruling 0085 A): the fixed time after which the sweep releases a
 * match-now reservation whose attempt never ran. `MATCH_AT_CREATE_RECOVERY_SECONDS`, read at each call; an integer from 60 to
 * 86400, anything else (unset, empty, fractional, out of range) is the 300-second default, so a typo cannot switch it off.
 */
export function matchRecoverySeconds(): number {
  const raw = process.env.MATCH_AT_CREATE_RECOVERY_SECONDS;
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return 300;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 60 && n <= 86_400 ? n : 300;
}

/**
 * Recover the match-now tasks whose one attempt never ran (the process died between the create commit and the attempt):
 * a reservation older than the bound is claimed with ONE guarded write (`match_claimed_at`, so two sweeps or instances make
 * the attempt once between them) and then gets exactly the usual single-shot attempt, `matchTaskNow`, which carries the claim
 * as a token (an attempt superseded by a later reclaim neither starts nor writes): assigned, or marked
 * match-failed with one of the five reasons, never retried. A claim whose own attempt died is reclaimable only after the
 * bound again. A task that is not pending, is assigned, or has no reservation (never reserved, assigned, cancelled,
 * parked then made ready) is never selected. Returns the attempts this call made.
 */
export async function recoverInterruptedMatches(db: PrismaClient, now: Date, limit = 100): Promise<number> {
  const cutoff = new Date(now.getTime() - matchRecoverySeconds() * 1000);
  const stale: Prisma.AgentTaskWhereInput = { matchPending: true, status: 'pending', assigneeWorkerId: null, assigneeUserId: null, createdAt: { lte: cutoff },
    OR: [{ matchClaimedAt: null }, { matchClaimedAt: { lte: cutoff } }] };
  const due = await db.agentTask.findMany({ where: stale, select: { id: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: limit });
  let attempts = 0;
  for (const { id } of due) {
    try {
      const claimed = await db.agentTask.updateMany({ where: { AND: [{ id }, stale] }, data: { matchClaimedAt: now } });
      if (claimed.count !== 1) continue; // another sweep took it
      attempts += 1;
      await matchTaskNow(db, id, now, now);
    } catch (err) {
      console.error('[task-matcher] recovering an interrupted match failed:', err);
    }
  }
  return attempts;
}

/** Same eligibility and reason ordering for single-shot and atomic batch matching. */
async function chooseMatchNow(
  db: Db, task: Awaited<ReturnType<Prisma.TransactionClient['agentTask']['findUniqueOrThrow']>>, now: Date,
  assign: (workerId: string, family: string) => Promise<AttemptOutcome>,
  excluded: ReadonlySet<string> = new Set(), poolIds?: ReadonlySet<string>, wantSkipped = false,
): Promise<{workerId: string; family: string; live: boolean; needsHostStart: boolean} | {reason: MatchFailureReason; skipped?: SkippedCandidate[]}> {
  const req = parseRequirements(task.requirements);
  let reason: MatchFailureReason = 'NOBODY_FREE';
  let skipped: SkippedCandidate[] | undefined;
  if (task.blocked) reason = 'NOBODY_FREE';
  else if (req.invalid) reason = 'REQUIREMENTS_EXCLUDED';
  else {
    // #4291: every candidate as this task's launch would run it (a worker no launch sets up is unchanged).
    const run = taskRunSettingsOf(task);
    const runFamilies = familyAvailabilityCache(db, task.appId, now);
    await runFamilies.ensure(run);
    const states = (await loadWorkerWorkStates(db, task.appId, now, { bySession: true })).filter(w => !poolIds || poolIds.has(w.id))
      .map(w => launchedAs(soloIfSessionEnding(w, task), run, runFamilies.available));
    const roles = states.filter(w => roleAllowed(req, w.role));
    const pool = req.teamWorkerId ? await matchingTeamPool(db, task.appId, req.teamWorkerId) : null;
    const team = roles.filter(w => !pool || pool.has(w.id));
    const groups = await loadAppModelGroups(db, task.appId);
    const eligible = team.filter(w => eligibleFor(req, { ...w, freeFamilies: w.families }, groups) !== null);
    const covering = await coveringSignals(db, task.appId, null, now);
    // #3816: the candidates are the workers of the asked role (and team pool); each is listed with every reason it was not taken.
    // A retired worker is listed with RETIRED plus every other reason that applies to it (V23), so its state is loaded; only a
    // failed match that asked for the answer pays for that read.
    // #3855 (V59): candidates the snapshot called free that the final assignment check refused. The captured outcome is authoritative:
    // such a worker is never also listed from the fresh retired read (a worker that retired mid-race carries NO_LONGER_FREE alone).
    const lostRace = new Set<string>();
    const explain = async (): Promise<SkippedCandidate[]> => {
      const retired = pool ? [] : (await loadWorkerWorkStates(db, task.appId, now, { bySession: true, retiredOnly: true })).filter(w => roleAllowed(req, w.role) && !lostRace.has(w.id));
      return [
      ...retired.map(w => ({ workerId: w.id, name: w.name, reasons: MATCH_SKIP_REASONS.filter(r => r === 'RETIRED' || skipReasonsOf(req, w, groups, covering.has(w.id)).includes(r)) })),
      ...team.map(w => {
        const reasons = skipReasonsOf(req, w, groups, covering.has(w.id));
        return { workerId: w.id, name: w.name, reasons: lostRace.has(w.id) ? ['NO_LONGER_FREE' as MatchSkipReason] : reasons };
      }),
    ].filter(c => c.reasons.length > 0).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.workerId.localeCompare(b.workerId));
    };
    const stoppedCreator = task.createdByWorkerId && timeStoppedWorkers(covering).has(task.createdByWorkerId);
    if (stoppedCreator) reason = 'STOP_SIGNAL';
    else if (roles.length === 0) reason = 'NO_ROLE';
    else if (pool && team.length === 0) reason = 'TEAM_POOL_EMPTY';
    else if (eligible.length === 0) reason = 'REQUIREMENTS_EXCLUDED';
    else {
      const free = eligible.filter(w => !excluded.has(w.id) && w.free && matchable(w));
      if (free.length && free.every(w => covering.has(w.id))) reason = 'STOP_SIGNAL';
      for (const w of free.filter(w => !covering.has(w.id)).sort((a,b) => tierPreference(workerTier(a)) - tierPreference(workerTier(b)) || compareRank(a,b))) {
        const family = eligibleFor(req, w, groups)!;
        const outcome = await assign(w.id, family);
        if (outcome === 'assigned') {
          return { workerId: w.id, family, live: w.live, needsHostStart: needsHostStart(w) };
        }
        if (outcome === 'worker-not-free') lostRace.add(w.id);
        if (outcome === 'task-gone') break;
      }
    }
    // #3855 (V59): a worker the snapshot called free but that the final assignment check then refused (a lost race) is listed with
    // NO_LONGER_FREE alone. Reading again for the condition would race the same way, so none is named.
    if (wantSkipped) skipped = await explain();
  }
  return skipped ? { reason, skipped } : { reason };
}

/** #3243: caller supplies fresh pending, unassigned match rows and holds the stop,
 * graph, reportsTo and pool-worker locks before any task row write. Re-holds in
 * tryAssignInTx are same-transaction, same-mode. No commit, failure mark or launch
 * here; caller rolls back its entire batch on a reason. */
export async function matchTaskNowInTx(
  tx: Prisma.TransactionClient, taskId: string, now: Date, excluded: ReadonlySet<string>, poolIds: ReadonlySet<string>,
): Promise<{workerId: string; family: string; live: boolean; needsHostStart: boolean} | {reason: MatchFailureReason}> {
  const task = await tx.agentTask.findUniqueOrThrow({ where: { id: taskId } });
  const anchor = anchorNow();
  return chooseMatchNow(tx, task, now, (workerId, family) =>
    tryAssignInTx(tx, task, workerId, family, now, {}, anchor, true), excluded, poolIds);
}
