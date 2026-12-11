// Tickers — #1747 (Tickers S1, epic #1659; plan hrn:node:hadronmemory.com:hadron-server:design:named-heartbeats).
//
// An App owns TICKERS: named, cadenced wake schedules. Workers SUBSCRIBE to the
// ones they want (cor:agt:080:02). S1 is the data and the authority over it:
// the models, the CRUD, who may subscribe whom, the may-subscribe-workers
// grant and its announcement. Nothing READS a subscription until S2 (due wakes)
// and nobody is subscribed until S4's seed, so behaviour is unchanged.
//
// THE ACTOR is the agent-task actor (resolveTaskActor, #1705): a worker through
// its session, with a person behind the request, or a person as themselves. A
// bare App key is refused (it is concealed as "App not found"), with ONE
// exception, read-only (#2931, V6): the App's own live `host:operate` key reads
// the tickers and subscriptions of the workers ITS HOST registers, through
// `tickers`, `tickersPage`, `ticker` and `Ticker.subscribers` only, never over
// MCP, each read recorded as a host-key use (cor:agt:070:07). EVERY WRITE
// re-gates inside its transaction (`inTaskWriteTx`): the authority anchors
// SHARED, the actor re-resolved on the transaction client, then the decision
// below on rows locked in that transaction. `managesApp` counts a person acting
// as themselves only; #3321: `actorManagesApp` judges it on the holder for a
// worker that brings a clear instruction (cor:dmo:050:12), and records the act.
//
// AUTHORIZATION (src/lib/tickers/policy.ts holds the pure matrix):
//   create          any App participant, or a session bound to a worker of the
//                   App, up to the App's live-ticker cap (cor:agt:080:18)
//   edit/delete     the owner, the holder of the owning worker, whoever manages
//   settings        whoever manages the App (080:19)
//   subscribe       its holder, whoever manages; the worker itself, only at or
//                   below the self-subscription cadence (R3); the grant holder
//                   for OTHER workers (N1), with a person behind it (N2) (080:20)
//   wake settings   the worker itself, its holder, whoever manages (080:21)
//   grant/revoke    whoever manages the App (080:24)
//
// CONCEALMENT: a ticker or App the caller cannot reach reads as TICKER_NOT_FOUND
// / APP_NOT_FOUND, never Forbidden — no existence oracle over ids.
//
// S2 (#1748) adds Ticker.nextTickAt/lastTickAt and WorkerWakeSettings.dormant
// (tick and dormancy are decided once, in src/lib/tickers). NOT BUILT: the owner
// succession of cor:agt:080:18 (Proposed).

import { type ActAdmission, type ActInstruction } from '../../../../platform/lib/auth/instructedAct.js';
import { managesApp } from '../../../../platform/lib/auth/appManagement.js';
import { admitAppManagement, requireInstructedActKeepingRuns, callerIsWorkerSession, lockCallerSession, readActInstruction } from '../../../../platform/api/graphql/schema/resolvers.instruction.js';
import { appendCredentialInstructionEvent } from '../../../../proj/lib/agentTasks/events.js';
import { isDeepStrictEqual } from 'node:util';
import { GraphQLError, type GraphQLResolveInfo } from 'graphql';
import { RegisterLookup, type RegisterEntry } from '../../../lib/actionRegister/lookup.js';
import { boundedRead, emitTaskWarnings } from '../../../../proj/api/graphql/schema/resolvers.taskWarnings.js';
import { ALARM_REASONS, isAlarmReason, partitionReasons } from '../../../lib/tickers/alarmReasons.js';
import { tickCodeOfSlug } from '../../../lib/tickers/tickCode.js';
import { loadDeliverySettings, parseDeliverySettingsPatch, validateDeliverySettings, type DeliverySettings } from '../../../lib/tickers/deliverySettings.js';
import { Prisma, type PrismaClient } from '../../../../../generated/prisma/index.js';
import { launchAfterTeamResume } from '../../../lib/hostOperations/launch.js';
import { type Context, getAccessibleMemoryIds, pageArgs, pageEnvelope } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import {
  type TaskApp,
  type TaskActor,
  actorManagesApp,
  inTaskWriteTx,
  loadApp,
  managerArmAfterOwn,
  recordInstructedManagerAct,
  requireWritable,
  resolveParticipatedApp,
  resolveTaskActor,
  taskError,
  withInstruction,
  inHostKeyTickerReadTx,
  withHostKeyTickerApp,
} from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { recordingRefusal } from './resolvers.hostOperation.js';
import { appKeyCaller } from '../../../../platform/lib/appKeyScopes/scopes.js';
import { recordHostKeyUseApart } from '../../../lib/hostOperations/hostKey.js';
import { hostWorkersWhere } from '../../../lib/tickers/wakeKeyScope.js';
import { resolveWorkerRef } from '../../../../platform/lib/entityRef/workerRef.js';
import { composeWorkerUrn } from '../../../../../shared/lib/entityRef/workerUrn.js';
import { WorkerNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveChannelRefId } from '../../../../platform/lib/entityRef/channelRef.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import { mentionTokenOf } from '../../../../platform/lib/mentionToken.js';
import { normalizeUrnForLookup } from '../../../../../shared/lib/urn.js';
import {
  APP_GRANT_NAMES,
  GRANT_ENUM_TO_NAME,
  GRANT_NAME_TO_ENUM,
  GRANT_SUBSCRIBE_WORKERS,
  MENTION_WAKE,
  TICKER_CAP_CEILING,
  TICKER_CHANNELS_MAX,
  TICKER_HARD_FLOOR_SECONDS,
  TICKER_MAX_CADENCE_SECONDS,
  TICKER_NAME_MAX,
  TICKER_RELEVANCE,
  type AppGrantName,
} from '../../../lib/tickers/bounds.js';
import { decideSubscribe, mayChangeWakeSettings, mayEditTicker, type PolicyActor } from '../../../lib/tickers/policy.js';
import { defaultWakeBudget } from '../../../lib/tickers/dueWakes.js';
import { resolveRoleAgentTickers } from '../../../lib/tickers/roleAgentSubscriptions.js';
import { validateQuietHours } from '../../../lib/tickers/quietHours.js';
import { currentTick, nextTickAfter, tickTime } from '../../../lib/tickers/ticks.js';
import { isWorkerDormant } from '../../../../platform/lib/sessionActivity.js';
import { loadWorkersActivity } from '../../../../platform/api/graphql/schema/resolvers.worker.js';
import { nextFreeTickerSlug } from '../../../lib/tickers/tickerSlug.js';
import { TickerNotFoundError, composeTickerUrn, resolveTickerRef } from '../../../lib/tickers/tickerRef.js';
import { requirePersonOnlyAct } from '../../../../auth/lib/auth/personAsThemselves.js';
import { userUrn } from '../../../../auth/lib/userHandle.js';
import {
  GeneratedAgentNotInstalledError, GeneratedNameTooLongError, GeneratedTickerLimitError, GeneratedTickerNameTakenError,
  applyAgentTickerTemplates,
} from '../../../lib/tickers/agentTickerTemplates.js';

// ── Errors ────────────────────────────────────────────────────────────────

const badInput = (message: string): GraphQLError => taskError('BAD_USER_INPUT', message);
// #5168: neither refusal relays the caller's ref (their own text, possibly a pasted secret).
const tickerNotFound = (_ref: string): GraphQLError => taskError('TICKER_NOT_FOUND', 'Ticker not found.');
const workerNotFound = (_ref: string): GraphQLError => taskError('WORKER_NOT_FOUND', 'Worker not found.');

// ── Rows ──────────────────────────────────────────────────────────────────

type TickerRow = Prisma.TickerGetPayload<Record<string, never>>;
type SubscriptionRow = Prisma.TickerSubscriptionGetPayload<Record<string, never>>;
type ExclusionRow = Prisma.WorkerTickerExclusionGetPayload<Record<string, never>>;

const toPolicyActor = (a: TaskActor): PolicyActor =>
  a.kind === 'worker' ? { kind: 'worker', workerId: a.workerId, userId: a.userId } : { kind: 'user', userId: a.userId };

function stamp(ctx: Context) {
  const a = currentActor();
  return { by: ctx.userId ?? null, byWorkerId: a.workerId, byAgentId: a.agentId };
}
function createdStamp(ctx: Context) {
  const s = stamp(ctx);
  return {
    createdBy: s.by, createdByWorkerId: s.byWorkerId, createdByAgentId: s.byAgentId,
    updatedBy: s.by, updatedByWorkerId: s.byWorkerId, updatedByAgentId: s.byAgentId,
  };
}
function updatedStamp(ctx: Context) {
  const s = stamp(ctx);
  return { updatedBy: s.by, updatedByWorkerId: s.byWorkerId, updatedByAgentId: s.byAgentId };
}

/** Run a write on an App under the shared transaction gate; a refusal is concealed as `refused()`. */
export async function writeInApp<T>(
  ctx: Context,
  app: TaskApp,
  actor: TaskActor,
  refused: () => GraphQLError,
  write: (tx: Prisma.TransactionClient, txCtx: Context, fresh: TaskApp, actor: TaskActor) => Promise<T>,
  options: { lockMode?: 'shared' | 'exclusive'; lockWorkerIds?: readonly (string | null | undefined)[]; wakeBudgetLock?: boolean } = {},
): Promise<T> {
  requireWritable(ctx, app);
  return inTaskWriteTx(ctx, app, actor, refused, (tx, txCtx, fresh) => write(tx, txCtx, fresh, actor), options);
}

// ── Validation ────────────────────────────────────────────────────────────

/**
 * C0 (incl. NUL, TAB, LF, CR, ESC), DEL, C1 (incl. NEL), and the Unicode line/paragraph
 * separators. The wake nudge types a ticker name into a worker's terminal header, so a
 * name that spans lines or carries an escape sequence would read as separate input. (#2756)
 */
// eslint-disable-next-line no-control-regex
const NAME_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

export function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name === '') throw badInput('A ticker needs a name.');
  if (name.length > TICKER_NAME_MAX) throw badInput(`A ticker name is at most ${TICKER_NAME_MAX} characters.`);
  if (NAME_CONTROL_CHARS.test(name)) throw badInput('A ticker name cannot contain control characters or line breaks.');
  return name;
}

type TickerSettings = {
  tickerMinCadenceSeconds: number;
  tickerSelfSubscribeCadenceSeconds: number;
  tickerLiveCap: number;
  wakeDailyBudget: number | null;
};
export const SETTINGS_SELECT = {
  tickerMinCadenceSeconds: true, tickerSelfSubscribeCadenceSeconds: true, tickerLiveCap: true, wakeDailyBudget: true,
  deliveryBusyDelaySeconds: true, deliveryStuckWindowSeconds: true, deliveryDarkAlarmWindowSeconds: true,
  deliveryHostAlarmWindowSeconds: true, deliveryCheckPeriodSeconds: true, deliveryFailedChecksToOverdue: true,
} as const;

function checkCadence(cadence: unknown, settings: TickerSettings): number {
  if (
    typeof cadence !== 'number' || !Number.isInteger(cadence) ||
    cadence < settings.tickerMinCadenceSeconds || cadence > TICKER_MAX_CADENCE_SECONDS
  ) {
    throw taskError(
      'TICKER_CADENCE_OUT_OF_RANGE',
      `A ticker's cadence is a whole number of seconds from ${settings.tickerMinCadenceSeconds} (this App's floor) to ${TICKER_MAX_CADENCE_SECONDS}.`,
      { min: settings.tickerMinCadenceSeconds, max: TICKER_MAX_CADENCE_SECONDS },
    );
  }
  return cadence;
}

export function checkQuietHours(input: unknown): Prisma.InputJsonObject {
  const v = validateQuietHours(input);
  if (!v.ok) throw taskError('TICKER_QUIET_HOURS_INVALID', v.reason);
  return v.value as unknown as Prisma.InputJsonObject;
}

/** The closed set of ticker reasons (cor:agt:080:01). Stored kebab-case; the GraphQL enum spells them in capitals. */
export const TICKER_REASONS = ['read-team-channel', 'every-tick', 'live-check'] as const;
export function checkReasons(list: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(list) || (list.length === 0 && !allowEmpty)) throw badInput('reasons must name at least one reason: a ticker with none would never fire.');
  const out = new Set<string>();
  for (const x of list) {
    const k = typeof x === 'string' ? x.toLowerCase().replace(/_/g, '-') : '';
    if (!(TICKER_REASONS as readonly string[]).includes(k)) throw badInput(`reasons are from: ${TICKER_REASONS.join(', ')}.`);
    out.add(k);
  }
  return TICKER_REASONS.filter((k) => out.has(k));
}

/** #5794: alarm reasons are exact `alarm:<event-type>` strings from {@link ALARM_REASONS}; nothing is normalized. */
export function checkAlarmReasons(list: unknown): string[] {
  if (!Array.isArray(list)) throw badInput('alarmReasons must be a list.');
  const out = new Set<string>();
  for (const x of list) {
    if (typeof x !== 'string' || !ALARM_REASONS.includes(x)) throw badInput(`alarmReasons are from: ${ALARM_REASONS.join(', ')}.`);
    out.add(x);
  }
  return ALARM_REASONS.filter((k) => out.has(k));
}

/**
 * #5794: the stored `reasons` of a ticker or template from its two input fields, validated and combined: the closed three,
 * then the alarm kinds. A field left out (undefined or null) keeps its current partition on an update (`existing`);
 * an explicit empty list removes it. On a create a missing `reasons` is `[read-team-channel]` unless `alarmReasons`
 * names something, so an alarm-only ticker does not also read the channel. The combined set is never empty (cor:agt:080:01).
 */
export function combineReasons(input: { reasons?: unknown; alarmReasons?: unknown }, existing?: readonly string[]): string[] {
  const has = (v: unknown) => v !== undefined && v !== null;
  const alarm = has(input.alarmReasons) ? checkAlarmReasons(input.alarmReasons) : existing ? partitionReasons(existing).alarm : [];
  const base = has(input.reasons)
    ? checkReasons(input.reasons, true)
    : existing ? partitionReasons(existing).base : alarm.length > 0 ? [] : ['read-team-channel'];
  const all = [...base, ...alarm];
  if (all.length === 0) throw badInput('reasons must name at least one reason: a ticker with none would never fire.');
  return all;
}
/** #5794: the closed-enum half of a stored reasons array; an alarm string never reaches `TickerReason`. */
export const enumReasons = (stored: readonly string[]) => partitionReasons(stored).base.map(reasonEnum);
export const alarmReasonsOf = (stored: readonly string[]) => partitionReasons(stored).alarm;
export const reasonEnum = (k: string) => k.toUpperCase().replace(/-/g, '_');

export function checkRelevance(r: unknown): string {
  if (typeof r !== 'string' || !(TICKER_RELEVANCE as readonly string[]).includes(r)) {
    throw badInput(`relevance is one of ${TICKER_RELEVANCE.join(', ')}.`);
  }
  return r;
}

function parseDate(value: unknown, field: string): Date {
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) throw badInput(`${field} is not a valid date-time.`);
  return d;
}

/**
 * Channels named by a ticker must exist and be ones the caller can read. The
 * list is NEVER a grant (cor:agt:080:01): a wake intersects it with the
 * subscriber's own read gate at computation time (S2). Checking the author here
 * keeps a ticker from being a probe for channel ids.
 */
async function checkChannels(ctx: Context, refs: unknown): Promise<string[]> {
  if (!Array.isArray(refs)) throw badInput('channelRefs is a list of channel ids or URNs.');
  const uniqueRefs = [...new Set(refs.map((x) => String(x)))];
  if (uniqueRefs.length > TICKER_CHANNELS_MAX) throw badInput(`At most ${TICKER_CHANNELS_MAX} channels.`);
  if (uniqueRefs.length === 0) return [];
  // #5080: each ref (an id or a chat-root node URN) is resolved first, and the read gate runs on the RESOLVED rows. A ref
  // that names nothing, and one the caller cannot read, get the same single refusal (cor:api:140:02), worded alike for
  // an id and a URN. The ticker stores the resolved ids, so the column is unchanged.
  const resolved = await Promise.all(uniqueRefs.map((r) => resolveChannelRefId(ctx.db, r)));
  const unique = [...new Set(resolved.filter((id): id is string => id !== null))];
  const rows = await ctx.db.channel.findMany({
    where: { id: { in: unique }, deletedAt: null },
    select: { id: true, memoryId: true },
  });
  const accessible = await getAccessibleMemoryIds(ctx);
  const ok = new Set(rows.filter((r) => accessible.includes(r.memoryId)).map((r) => r.id));
  if (resolved.some((id) => id === null || !ok.has(id))) throw badInput('A channel in channelRefs does not exist or is not readable by you.');
  return unique;
}

// ── Loading ───────────────────────────────────────────────────────────────

async function appOf(ctx: Context, appId: string): Promise<TaskApp> {
  const app = await loadApp(ctx, appId);
  if (!app) throw taskError('APP_NOT_FOUND', 'App not found.');
  return app;
}

/** A ticker the caller can reach, with its App and actor — or throws TICKER_NOT_FOUND. */
async function loadReachableTicker(
  ctx: Context,
  ref: string,
  opts: { allowDeleted?: boolean } = {},
): Promise<{ ticker: TickerRow; app: TaskApp; actor: TaskActor }> {
  let id: string;
  try {
    ({ id } = await resolveTickerRef(ctx.db, ref));
  } catch (e) {
    if (e instanceof TickerNotFoundError) throw tickerNotFound(ref);
    throw e;
  }
  const ticker = await ctx.db.ticker.findUnique({ where: { id } });
  if (!ticker || (ticker.deletedAt && !opts.allowDeleted)) throw tickerNotFound(ref);
  const app = await loadApp(ctx, ticker.appId);
  if (!app) throw tickerNotFound(ref);
  const actor = await resolveTaskActor(ctx, app);
  if (!actor) throw tickerNotFound(ref);
  return { ticker, app, actor };
}

/** A worker of `appId` by id or URN. Retired workers resolve. Anything else is WORKER_NOT_FOUND. */
async function loadWorkerOf(ctx: Context, appId: string, ref: string) {
  let id: string;
  try {
    ({ id } = await resolveWorkerRef(ctx.db, ref));
  } catch (e) {
    if (e instanceof WorkerNotFoundError) throw workerNotFound(ref);
    throw e;
  }
  const worker = await ctx.db.worker.findUnique({ where: { id } });
  if (!worker || worker.appId !== appId) throw workerNotFound(ref);
  return worker;
}

async function lockTicker(tx: Prisma.TransactionClient, id: string): Promise<TickerRow | null> {
  await tx.$queryRaw`SELECT id FROM tickers WHERE id = ${id} FOR UPDATE`;
  return tx.ticker.findUnique({ where: { id } });
}

async function lockWorker(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM workers WHERE id = ${id} FOR SHARE`;
  return tx.worker.findUnique({ where: { id } });
}

/** The actor's live may-subscribe-workers grant, read FOR SHARE so a revocation orders against the write (N2). */
async function liveGrantFor(tx: Prisma.TransactionClient, appId: string, actor: TaskActor): Promise<string | null> {
  if (actor.kind !== 'worker') return null;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM app_grants
    WHERE app_id = ${appId} AND grantee_worker_id = ${actor.workerId}
      AND name = ${GRANT_SUBSCRIBE_WORKERS} AND revoked_at IS NULL
    FOR SHARE`;
  return rows[0]?.id ?? null;
}

/**
 * Serialize ticker creation, renames, cadence edits and settings changes per App,
 * so the live cap, the slug mint, the live-name rule and the cadence floor cannot
 * race. Taken BEFORE the ticker row everywhere (create and settings hold no ticker
 * row; subscribe takes the ticker row and never this), so there is no cycle.
 */
export async function lockAppTickers(tx: Prisma.TransactionClient, appId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`tickers:${appId}`}, 0))`;
}

export async function assertNameFree(tx: Prisma.TransactionClient, appId: string, name: string, exceptId?: string): Promise<void> {
  const clash = await tx.ticker.findFirst({
    where: { appId, deletedAt: null, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (clash) throw taskError('TICKER_NAME_TAKEN', `This App already has a live ticker named "${name}" (names ignore case).`);
}

// ── Ticker CRUD ───────────────────────────────────────────────────────────

type TickerInput = {
  name: string;
  cadenceSeconds: number;
  anchorAt?: Date | string | null;
  quietHours?: unknown;
  channelRefs?: string[] | null;
  relevance?: string | null;
  reasons?: string[] | null;
  /** #5794: canonical `alarm:<event-type>` strings; see {@link combineReasons}. */
  alarmReasons?: string[] | null;
  enabled?: boolean | null;
};
type TickerPatch = Partial<TickerInput> & { clearQuietHours?: boolean | null; clearChannels?: boolean | null };

// ── The host key's read (#2931) ───────────────────────────────────────────

/**
 * #2931 — the App key a ticker read is judged as a host key for, or null for everyone else. Never over MCP (R-e;
 * Holger V2/V3: no agent-team MCP), so an MCP connection authenticated by the key takes today's participant path and
 * gets today's refusal, whichever tool delegates here.
 */
function tickerReadKey(ctx: Context): { appKeyId: string; appId: string } | null {
  return ctx.transport === 'mcp' ? null : appKeyCaller(ctx);
}

/** The live tickers of `appId` that a worker registered on `hostId` subscribes to (V6; the due-wake host set, 080:22). */
function hostTickersWhere(appId: string, hostId: string): Prisma.TickerWhereInput {
  return { appId, deletedAt: null, subscriptions: { some: { endedAt: null, worker: hostWorkersWhere(appId, hostId) } } };
}

const TICKER_ORDER: Prisma.TickerOrderByWithRelationInput[] = [{ createdAt: 'asc' }, { id: 'asc' }];

/** A host key's read: refusals recorded with their code; an admitted read recorded with its count, apart from the read. */
async function hostKeyRead<T>(ctx: Context, key: { appKeyId: string; appId: string }, read: () => Promise<{ out: T; count: number }>): Promise<T> {
  const { out, count } = await recordingRefusal(ctx, 'read', null, read);
  await recordHostKeyUseApart(ctx.db, key, 'read', { count });
  return out;
}

/**
 * A ticker read that is not judged as a host key's (an MCP connection, R-e) still refuses an App key as today; a key that
 * is or was a host key has that refusal recorded with its code (cor:agt:070:07). Anyone else records nothing.
 */
function keyRefusalRecorded<T>(ctx: Context, read: () => Promise<T>): Promise<T> {
  return appKeyCaller(ctx) ? recordingRefusal(ctx, 'read', null, read) : read();
}

export const tickerQueries = {
  tickers: async (_: unknown, { appRef }: { appRef: string }, ctx: Context) => {
    const key = tickerReadKey(ctx);
    if (key) {
      return hostKeyRead(ctx, key, async () => {
        const rows = await withHostKeyTickerApp(ctx, appRef, (c, app, hostId) =>
          c.db.ticker.findMany({ where: hostTickersWhere(app.id, hostId), orderBy: TICKER_ORDER }));
        return { out: rows, count: rows.length };
      });
    }
    return keyRefusalRecorded(ctx, async () => {
      const { app } = await resolveParticipatedApp(ctx, appRef);
      return ctx.db.ticker.findMany({ where: { appId: app.id, deletedAt: null }, orderBy: TICKER_ORDER });
    });
  },

  /** #2213 — `tickers` as a page: the same gate, rows and order, counted and read in one snapshot. */
  tickersPage: async (_: unknown, args: { appRef: string; limit?: number | null; offset?: number | null }, ctx: Context) => {
    const { take, skip } = pageArgs(args);
    const key = tickerReadKey(ctx);
    if (key) {
      // One statement is one snapshot: the anchored read is READ COMMITTED, so the host's (cap-bounded) rows are read
      // once and counted, rather than counted and paged in two statements that could disagree.
      return hostKeyRead(ctx, key, async () => {
        const rows = await withHostKeyTickerApp(ctx, args.appRef, (c, app, hostId) =>
          c.db.ticker.findMany({ where: hostTickersWhere(app.id, hostId), orderBy: TICKER_ORDER }));
        const items = rows.slice(skip, skip + take);
        return { out: pageEnvelope(items, rows.length, skip), count: items.length };
      });
    }
    const { app } = await keyRefusalRecorded(ctx, () => resolveParticipatedApp(ctx, args.appRef));
    const where = { appId: app.id, deletedAt: null };
    const [total, items] = await ctx.db.$transaction([
      ctx.db.ticker.count({ where }),
      ctx.db.ticker.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take, skip }),
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return pageEnvelope(items, total, skip);
  },

  ticker: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    try {
      const key = tickerReadKey(ctx);
      if (key) return await hostKeyRead(ctx, key, async () => ({ out: await hostKeyTicker(ctx, key, ref), count: 1 }));
      return (await keyRefusalRecorded(ctx, () => loadReachableTicker(ctx, ref))).ticker;
    } catch (e) {
      if (e instanceof GraphQLError && e.extensions?.code === 'TICKER_NOT_FOUND') return null;
      throw e;
    }
  },

  appTickerSettings: async (_: unknown, { appRef }: { appRef: string }, ctx: Context) => {
    const { app } = await resolveParticipatedApp(ctx, appRef);
    return settingsOut(ctx.db, app.id);
  },

  workerWakeSettings: async (_: unknown, { workerRef }: { workerRef: string }, ctx: Context) => {
    const worker = await workerForRead(ctx, workerRef);
    const row = await ctx.db.workerWakeSettings.findUnique({ where: { workerId: worker.id } });
    return wakeSettingsOut(worker.id, row);
  },
};

/**
 * #2931 — one ticker for a host key: its own App's, live, and subscribed by a worker its host registers; anything
 * else is TICKER_NOT_FOUND (answered as null). The App is judged before anything about the ticker is read under it.
 */
async function hostKeyTicker(ctx: Context, key: { appKeyId: string; appId: string }, ref: string): Promise<TickerRow> {
  let id: string;
  try {
    ({ id } = await resolveTickerRef(ctx.db, ref));
  } catch (e) {
    if (e instanceof TickerNotFoundError) throw tickerNotFound(ref);
    throw e;
  }
  const head = await ctx.db.ticker.findUnique({ where: { id }, select: { appId: true } });
  if (!head || head.appId !== key.appId) throw tickerNotFound(ref);
  return inHostKeyTickerReadTx(ctx, head.appId, () => { throw tickerNotFound(ref); }, async (c, app, hostId) => {
    const ticker = await c.db.ticker.findFirst({ where: { id, ...hostTickersWhere(app.id, hostId) } });
    if (!ticker) throw tickerNotFound(ref);
    return ticker;
  });
}

/** Resolve a worker the caller may see: any worker of an App the caller participates in. */
async function workerForRead(ctx: Context, ref: string) {
  let id: string;
  try {
    ({ id } = await resolveWorkerRef(ctx.db, ref));
  } catch (e) {
    if (e instanceof WorkerNotFoundError) throw workerNotFound(ref);
    throw e;
  }
  const worker = await ctx.db.worker.findUnique({ where: { id } });
  if (!worker) throw workerNotFound(ref);
  const app = await loadApp(ctx, worker.appId);
  if (!app || !(await resolveTaskActor(ctx, app))) throw workerNotFound(ref);
  return worker;
}

const tickerEntryReads = new WeakMap<Context, Map<string, Promise<RegisterEntry>>>();
function readTickerEntry(ctx: Context, appId: string, code: string): Promise<RegisterEntry> {
  let memo = tickerEntryReads.get(ctx);
  if (!memo) { memo = new Map(); tickerEntryReads.set(ctx, memo); }
  const key = appId + '\u0000' + code;
  let result = memo.get(key);
  if (!result) {
    result = boundedRead(ctx, (tx, deadline) => new RegisterLookup(tx, { ...ctx, db: tx } as unknown as Context, appId, deadline).entry(code));
    memo.set(key, result);
  }
  return result;
}

/** #3321: what an edit can change on a ticker; an edit leaving these as they were is a no-op and writes no record. */
const tickerTerms = (t: Pick<TickerRow, 'name' | 'cadenceSeconds' | 'anchorAt' | 'quietHours' | 'channelIds' | 'relevance' | 'reasons' | 'enabled'>) => ({
  name: t.name, cadenceSeconds: t.cadenceSeconds, anchorAt: t.anchorAt, quietHours: t.quietHours,
  channelIds: t.channelIds, relevance: t.relevance, reasons: t.reasons, enabled: t.enabled,
});

const crudMutations = {
  createTicker: async (_: unknown, { appRef, input }: { appRef: string; input: TickerInput }, ctx: Context, info?: GraphQLResolveInfo) => {
    const { app, actor } = await resolveParticipatedApp(ctx, appRef);
    // Shape that needs no row, checked before the transaction.
    const name = cleanName(input.name);
    const quiet = input.quietHours == null ? null : checkQuietHours(input.quietHours);
    const channelIds = input.channelRefs == null ? [] : await checkChannels(ctx, input.channelRefs);
    const relevance = input.relevance == null ? 'ALL' : checkRelevance(input.relevance);
    const reasons = combineReasons(input);
    const anchorAt = input.anchorAt == null ? new Date() : parseDate(input.anchorAt, 'anchorAt');
    const ticker = await writeInApp(ctx, app, actor, () => taskError('APP_NOT_FOUND', 'App not found.'), async (tx, txCtx, fresh) => {
      await lockAppTickers(tx, fresh.id);
      const settings = await tx.app.findUniqueOrThrow({ where: { id: fresh.id }, select: SETTINGS_SELECT });
      const cadence = checkCadence(input.cadenceSeconds, settings);
      const live = await tx.ticker.count({ where: { appId: fresh.id, deletedAt: null } });
      if (live >= settings.tickerLiveCap) {
        throw taskError(
          'TICKER_LIMIT_REACHED',
          `This App has ${live} live tickers, its limit. Delete one, or ask whoever manages the App to raise the limit.`,
          { liveCap: settings.tickerLiveCap },
        );
      }
      await assertNameFree(tx, fresh.id, name);
      const slug = await nextFreeTickerSlug(tx, fresh.id, name);
      return tx.ticker.create({
        data: {
          appId: fresh.id, name, slug, tickCode: tickCodeOfSlug(slug), cadenceSeconds: cadence, anchorAt,
          quietHours: quiet ?? Prisma.DbNull, channelIds, relevance,
          reasons,
          enabled: input.enabled ?? true,
          // The owner is whoever made the call, never an argument (cor:agt:080:18).
          ownerWorkerId: actor.kind === 'worker' ? actor.workerId : null,
          ownerUserId: actor.kind === 'user' ? actor.userId : null,
          ...createdStamp(txCtx),
        },
      });
    });
    try {
      const entry = await readTickerEntry(ctx, app.id, ticker.tickCode);
      if (entry.state !== 'FOUND') await emitTaskWarnings(ctx, info, app.id, { codes: ['ticker.code.unmapped'] });
    } catch { /* Advice never changes the committed ticker; failed reads do not produce a warning. */ }
    return ticker;
  },

  updateTicker: async (_: unknown, { ref, input, instruction }: { ref: string; input: TickerPatch; instruction?: ActInstruction | null }, ctx: Context) => {
    const { ticker: seen, app, actor: reached } = await loadReachableTicker(ctx, ref);
    const actor = withInstruction(reached, instruction);
    const name = input.name == null ? undefined : cleanName(input.name);
    if (input.quietHours != null && input.clearQuietHours) throw badInput('Send quietHours or clearQuietHours, not both.');
    if (input.channelRefs != null && input.clearChannels) throw badInput('Send channelRefs or clearChannels, not both.');
    const quiet = input.quietHours == null ? undefined : checkQuietHours(input.quietHours);
    const channelIds = input.channelRefs == null ? undefined : await checkChannels(ctx, input.channelRefs);
    const relevance = input.relevance == null ? undefined : checkRelevance(input.relevance);
    const reasonsGiven = input.reasons != null || input.alarmReasons != null;
    // Shape checks before any row is read; the merge with the stored partition runs on the locked row.
    if (input.reasons != null) checkReasons(input.reasons, true);
    if (input.alarmReasons != null) checkAlarmReasons(input.alarmReasons);
    const anchorAt = input.anchorAt == null ? undefined : parseDate(input.anchorAt, 'anchorAt');
    return writeInApp(ctx, app, actor, () => tickerNotFound(ref), async (tx, txCtx, fresh) => {
      // The App-wide lock first: a rename races a create or another rename for the
      // live name, and a cadence edit races a floor change.
      await lockAppTickers(tx, fresh.id);
      const t = await lockTicker(tx, seen.id);
      if (!t || t.deletedAt) throw tickerNotFound(ref);
      await requireMayEdit(tx, txCtx, fresh, actor, t, ref);
      const reasons = reasonsGiven ? combineReasons(input, t.reasons) : undefined;
      const settings = await tx.app.findUniqueOrThrow({ where: { id: fresh.id }, select: SETTINGS_SELECT });
      let cadence: number | undefined;
      if (input.cadenceSeconds != null) cadence = checkCadence(input.cadenceSeconds, settings);
      if (name !== undefined && name.toLowerCase() !== t.name.toLowerCase()) await assertNameFree(tx, fresh.id, name, t.id);
      // A faster cadence, or a wider relevance, spends more tokens for every live
      // subscriber. Each must be one the editor could subscribe at the new terms
      // (cor:agt:080:20, R3); otherwise the edit is a way round the subscribe rule.
      const faster = cadence !== undefined && cadence < t.cadenceSeconds;
      const wider = (relevance === 'ALL' && t.relevance !== 'ALL') || (reasons !== undefined && (['every-tick', 'live-check'] as const).some((r) => reasons.includes(r) && !t.reasons.includes(r))) || (reasons !== undefined && reasons.some((r) => isAlarmReason(r) && !t.reasons.includes(r)));
      if (faster || wider) {
        await requireSubscribersCovered(tx, txCtx, fresh, actor, t, cadence ?? t.cadenceSeconds, settings);
      }
      const edited = await tx.ticker.update({
        where: { id: t.id },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(cadence !== undefined ? { cadenceSeconds: cadence } : {}),
          ...(anchorAt !== undefined ? { anchorAt } : {}),
          ...(quiet !== undefined ? { quietHours: quiet } : input.clearQuietHours ? { quietHours: Prisma.DbNull } : {}),
          ...(channelIds !== undefined ? { channelIds } : input.clearChannels ? { channelIds: [] } : {}),
          ...(relevance !== undefined ? { relevance } : {}),
          ...(reasons !== undefined ? { reasons } : {}),
          ...(input.enabled != null ? { enabled: input.enabled } : {}),
          // #2429: any accepted edit of a generated ticker, even a no-op, takes it out of the miscast repair's bookkeeping.
          ...(t.generatedForWorkerId !== null ? { editedAt: new Date() } : {}),
          ...updatedStamp(txCtx),
        },
      });
      if (!isDeepStrictEqual(tickerTerms(t), tickerTerms(edited))) await recordInstructedManagerAct(tx, fresh.id, actor, 'ticker.update', { tickerId: t.id });
      return edited;
    });
  },

  deleteTicker: async (_: unknown, { ref, instruction }: { ref: string; instruction?: ActInstruction | null }, ctx: Context) => {
    const { ticker: seen, app, actor: reached } = await loadReachableTicker(ctx, ref);
    const actor = withInstruction(reached, instruction);
    await writeInApp(ctx, app, actor, () => tickerNotFound(ref), async (tx, txCtx, fresh) => {
      const t = await lockTicker(tx, seen.id);
      if (!t || t.deletedAt) throw tickerNotFound(ref);
      await requireMayEdit(tx, txCtx, fresh, actor, t, ref);
      const now = new Date();
      const s = stamp(txCtx);
      await tx.ticker.update({
        where: { id: t.id },
        data: { deletedAt: now, deletedBy: s.by, deletedByWorkerId: s.byWorkerId, deletedByAgentId: s.byAgentId, ...updatedStamp(txCtx) },
      });
      // A deleted ticker ends its subscriptions; the rows stay as history.
      await tx.tickerSubscription.updateMany({
        where: { tickerId: t.id, endedAt: null },
        data: {
          endedAt: now, endedReason: 'TICKER_DELETED',
          endedBy: s.by, endedByWorkerId: s.byWorkerId, endedByAgentId: s.byAgentId,
        },
      });
      // #5899: the workers' opt-outs from it end too, with their history; a new ticker is a distinct id and inherits none.
      await tx.workerTickerExclusion.updateMany({
        where: { tickerId: t.id, endedAt: null },
        data: { endedAt: now, endedReason: 'TICKER_DELETED', endedBy: s.by, endedByWorkerId: s.byWorkerId, endedByAgentId: s.byAgentId },
      });
      await recordInstructedManagerAct(tx, fresh.id, actor, 'ticker.delete', { tickerId: t.id });
    });
    return true;
  },

  setAppTickerSettings: async (
    _: unknown,
    { appRef, input, instruction }: { appRef: string; input: AppTickerSettingsPatch; instruction?: ActInstruction | null },
    ctx: Context,
  ) => (await writeAppSettings(ctx, appRef, input, undefined, instruction)).ticker,

};

/**
 * Every live subscriber must be one the editor could subscribe at `cadence`
 * (cor:agt:080:20 re-run, R3). The ticker row is already locked, so no subscribe
 * can add one meanwhile; worker rows are taken SHARED in id order, after the ticker
 * row, as `changeSubscription` does.
 */
async function requireSubscribersCovered(
  tx: Prisma.TransactionClient,
  txCtx: Context,
  app: TaskApp,
  actor: TaskActor,
  ticker: TickerRow,
  cadence: number,
  settings: TickerSettings,
): Promise<void> {
  const subs = await tx.tickerSubscription.findMany({
    where: { tickerId: ticker.id, endedAt: null },
    select: { workerId: true },
    orderBy: { workerId: 'asc' },
  });
  if (!subs.length) return;
  // The grant does not count here (Rook, #1750 delta): it is for subscribing OTHER
  // workers, announced to their holders; a speed-up it paid for would not be.
  const hasGrant = false;
  const refused: string[] = [];
  for (const { workerId } of subs) {
    const w = await lockWorker(tx, workerId);
    if (!w) continue;
    const d = decideSubscribe({
      actor: toPolicyActor(actor), manages: false, op: 'subscribe',
      target: { id: w.id, heldByUserId: w.heldByUserId },
      hasGrant,
    });
    if (!d.allow) refused.push(w.name);
  }
  // The manager arm covers every subscriber, so it is asked only for those no other arm covers: asked last, and once.
  if (refused.length && !(await actorManagesApp(txCtx, app, actor, actor.instructed))) {
    throw taskError(
      'TICKER_CADENCE_NEEDS_CONSENT',
      `That change makes this ticker cost more for ${refused.join(', ')}, and you could not subscribe ${refused.length === 1 ? 'that worker' : 'those workers'} to it at the new terms. ` +
        'Ask whoever holds them, or whoever manages the App, to make the change or to unsubscribe them first.',
      { workers: refused },
    );
  }
}

/** The edit gate for a ticker, decided on the locked row inside the transaction. */
async function requireMayEdit(
  tx: Prisma.TransactionClient,
  txCtx: Context,
  app: TaskApp,
  actor: TaskActor,
  ticker: TickerRow,
  ref: string,
): Promise<void> {
  // The owning worker's hold is read under a row lock: a release in flight either
  // commits first (and this edit is refused) or waits behind this write, so the
  // transaction never commits on holder authority already revoked.
  const holder = ticker.ownerWorkerId ? (await lockWorker(tx, ticker.ownerWorkerId))?.heldByUserId ?? null : null;
  const allows = (manages: boolean) => mayEditTicker({ actor: toPolicyActor(actor), manages, ticker, ownerWorkerHolderUserId: holder });
  if (!allows(await managerArmAfterOwn(txCtx, app, actor, () => allows(false)))) {
    // A participant who may SEE the ticker (080:18) is told why; the ref was already reachable.
    throw taskError('FORBIDDEN', 'Only the ticker\'s owner, its owning worker\'s holder, or whoever manages the App can change it.', { ref });
  }
}

type AppTickerSettingsPatch = {
  minCadenceSeconds?: number | null;
  selfSubscribeCadenceSeconds?: number | null;
  liveCap?: number | null;
  wakeDailyBudget?: number | null;
  clearWakeDailyBudget?: boolean | null;
};

/** #2025: both settings entry points use one manager/lock/validation/write transaction.
 * The App anchor is EXCLUSIVE before any other row, preserving existing ticker lock order.
 * Return the persisted projections while the deciding authority is still held.
 */
export async function writeAppSettings(
  ctx: Context, appRef: string, input: AppTickerSettingsPatch, rawDeliveryPatch?: unknown, instruction?: ActInstruction | null,
) {
  const participated = await resolveParticipatedApp(ctx, appRef);
  const { app } = participated;
  const actor = withInstruction(participated.actor, instruction);
  if (input.wakeDailyBudget != null && input.clearWakeDailyBudget) {
    throw badInput('Send wakeDailyBudget or clearWakeDailyBudget, not both.');
  }
  return writeInApp(ctx, app, actor, () => taskError('APP_NOT_FOUND', 'App not found.'), async (tx, txCtx, fresh) => {
    // cor:agt:080:19: whoever manages the App. Anyone else who can see the App is told so.
    if (!(await actorManagesApp(txCtx, fresh, actor, actor.instructed))) {
      throw taskError('FORBIDDEN', 'Only whoever manages this App can change its settings.');
    }
    const patch = rawDeliveryPatch === undefined ? {} : parseDeliverySettingsPatch(rawDeliveryPatch);
    await lockAppTickers(tx, fresh.id);
    const cur = await tx.app.findUniqueOrThrow({ where: { id: fresh.id }, select: SETTINGS_SELECT });
    const floor = patch.batchWindowSeconds ?? input.minCadenceSeconds ?? cur.tickerMinCadenceSeconds;
    const self = input.selfSubscribeCadenceSeconds ?? cur.tickerSelfSubscribeCadenceSeconds;
    const cap = input.liveCap ?? cur.tickerLiveCap;
    const budget = input.clearWakeDailyBudget ? null : input.wakeDailyBudget ?? cur.wakeDailyBudget;
    const out = (message: string) => taskError('TICKER_SETTINGS_OUT_OF_RANGE', message);
    const whole = (n: number) => Number.isInteger(n);
    if (!whole(floor) || floor < TICKER_HARD_FLOOR_SECONDS) {
      throw out(`The cadence floor is a whole number of seconds, at least ${TICKER_HARD_FLOOR_SECONDS}.`);
    }
    if (!whole(self) || self < floor || self > TICKER_MAX_CADENCE_SECONDS) {
      throw out(`The self-subscription cadence is between the floor (${floor}) and ${TICKER_MAX_CADENCE_SECONDS} seconds.`);
    }
    if (!whole(cap) || cap < 1 || cap > TICKER_CAP_CEILING) throw out(`The live-ticker cap is from 1 to ${TICKER_CAP_CEILING}.`);
    if (budget !== null && (!whole(budget) || budget < 0)) throw out('The daily wake budget is a whole number, 0 or more.');
    // Raising the floor above a live ticker's cadence is refused, naming the
    // tickers in the way, so none is ever silently out of bounds.
    if (floor > cur.tickerMinCadenceSeconds) {
      const inTheWay = await tx.ticker.findMany({
        where: { appId: fresh.id, deletedAt: null, cadenceSeconds: { lt: floor } },
        select: { name: true, slug: true, cadenceSeconds: true },
        orderBy: { name: 'asc' },
      });
      if (inTheWay.length) {
        throw taskError(
          'TICKER_SETTINGS_CONFLICT',
          `The floor ${floor}s is above the cadence of: ${inTheWay.map((t) => `${t.name} (${t.cadenceSeconds}s)`).join(', ')}. Slow or delete them first.`,
          { tickers: inTheWay.map((t) => t.slug) },
        );
      }
    }
    const delivery: DeliverySettings = {
      batchWindowSeconds: floor,
      busyDelaySeconds: patch.busyDelaySeconds ?? cur.deliveryBusyDelaySeconds,
      stuckWindowSeconds: patch.stuckWindowSeconds ?? cur.deliveryStuckWindowSeconds,
      checkPeriodSeconds: patch.checkPeriodSeconds ?? cur.deliveryCheckPeriodSeconds,
      failedChecksToOverdue: patch.failedChecksToOverdue ?? cur.deliveryFailedChecksToOverdue,
      darkAlarmWindowSeconds: patch.darkAlarmWindowSeconds ?? cur.deliveryDarkAlarmWindowSeconds,
      hostAlarmWindowSeconds: patch.hostAlarmWindowSeconds ?? cur.deliveryHostAlarmWindowSeconds,
    };
    validateDeliverySettings(delivery);
    const written = {
      tickerMinCadenceSeconds: floor, tickerSelfSubscribeCadenceSeconds: self,
      tickerLiveCap: cap, wakeDailyBudget: budget,
      deliveryBusyDelaySeconds: delivery.busyDelaySeconds,
      deliveryStuckWindowSeconds: delivery.stuckWindowSeconds,
      deliveryCheckPeriodSeconds: delivery.checkPeriodSeconds,
      deliveryFailedChecksToOverdue: delivery.failedChecksToOverdue,
      deliveryDarkAlarmWindowSeconds: delivery.darkAlarmWindowSeconds,
      deliveryHostAlarmWindowSeconds: delivery.hostAlarmWindowSeconds,
    };
    if (Object.entries(written).some(([k, v]) => cur[k as keyof typeof written] !== v)) {
      await tx.app.update({ where: { id: fresh.id }, data: written });
      await recordInstructedManagerAct(tx, fresh.id, actor, rawDeliveryPatch === undefined ? 'app.ticker-settings' : 'app.delivery-settings');
    }
    return { ticker: await settingsOut(tx, fresh.id), delivery: await loadDeliverySettings(tx, fresh.id) };
  }, { lockMode: 'exclusive' });
}

/**
 * #2138 §3.6 — the TEAM pause: a flag on the App, separate from every worker's own `pausedUntil`. Whoever manages the App
 * sets or clears it; a worker (whose session is the acting principal) cannot lift it, and ending it never touches a
 * self-pause. Idempotent: pausing an already-paused team keeps the original time, clearing an unpaused team is a no-op.
 */
export async function writeTeamPause(ctx: Context, appRef: string, paused: boolean, instruction?: ActInstruction | null) {
  const participated = await resolveParticipatedApp(ctx, appRef);
  const { app } = participated;
  const actor = withInstruction(participated.actor, instruction);
  // #4223: the pause this call lifted, if it lifted one (reset on a retried attempt).
  let lifted: Date | null = null;
  const view = await writeInApp(ctx, app, actor, () => taskError('APP_NOT_FOUND', 'App not found.'), async (tx, txCtx, fresh) => {
    if (!(await actorManagesApp(txCtx, fresh, actor, actor.instructed))) {
      throw taskError('FORBIDDEN', 'Only whoever manages this App can pause or resume the team.');
    }
    const cur = await tx.app.findUniqueOrThrow({ where: { id: fresh.id }, select: { teamPausedAt: true } });
    lifted = !paused ? cur.teamPausedAt : null;
    if (paused && !cur.teamPausedAt) await tx.app.update({ where: { id: fresh.id }, data: { teamPausedAt: new Date() } });
    if (!paused && cur.teamPausedAt) await tx.app.update({ where: { id: fresh.id }, data: { teamPausedAt: null, teamResumedAt: new Date() } }); // the end restarts every worker's check clock
    if (paused !== (cur.teamPausedAt !== null)) await recordInstructedManagerAct(tx, fresh.id, actor, paused ? 'team.pause' : 'team.resume');
    return { teamPausedAt: (await tx.app.findUniqueOrThrow({ where: { id: fresh.id }, select: { teamPausedAt: true } })).teamPausedAt };
  }, { lockMode: 'exclusive' });
  // #4223: the lift committed. Tasks assigned during the pause were not started (launchForAssignment); start them now.
  if (lifted) await launchAfterTeamResume(ctx.db as PrismaClient, app.id, lifted);
  return view;
}

// ── Settings projections ──────────────────────────────────────────────────

async function settingsOut(db: Pick<Context['db'], 'app' | 'worker'>, appId: string) {
  const s = await db.app.findUniqueOrThrow({ where: { id: appId }, select: SETTINGS_SELECT });
  let budget = s.wakeDailyBudget;
  const derived = budget === null;
  if (derived) {
    // cor:agt:080:05 (Decided, Q11): the roster (workers not retired) x (86,400 / self-subscribe cadence) x 2.
    // The same number the wake enforcement uses (src/lib/tickers/dueWakes.ts), so the settings never disagree with it.
    const roster = await db.worker.count({ where: { appId, retiredAt: null } });
    budget = defaultWakeBudget(roster, s.tickerSelfSubscribeCadenceSeconds);
  }
  return {
    minCadenceSeconds: s.tickerMinCadenceSeconds,
    selfSubscribeCadenceSeconds: s.tickerSelfSubscribeCadenceSeconds,
    liveCap: s.tickerLiveCap,
    dailyWakeBudget: budget as number,
    dailyWakeBudgetDerived: derived,
  };
}

type WakeSettingsRow = {
  mentions: string; pausedUntil: Date | null;
};
function wakeSettingsOut(workerId: string, row: WakeSettingsRow | null) {
  return {
    workerId, mentions: row?.mentions ?? 'IMMEDIATE', pausedUntil: row?.pausedUntil ?? null,
  };
}

// ── Subscriptions ─────────────────────────────────────────────────────────

type SubscribeOutcome = {
  /** Null only on a role-only self-end: no individual row ever existed, and none is invented (the exclusion is the record). */
  subscription: SubscriptionRow | null;
  authority: 'manager' | 'holder' | 'self' | 'grant';
  changed: boolean;
  /** #5899: the worker's live opt-out from this ticker when the call returned (null after any subscribe). */
  exclusion: ExclusionRow | null;
  ticker: TickerRow;
  worker: { id: string; name: string; heldByUserId: string | null };
  grantee: { id: string; name: string; heldByUserId: string | null } | null;
};

/** End a worker's live subscription row, keeping it as history (reason UNSUBSCRIBED). */
async function endLiveSubscription(
  tx: Prisma.TransactionClient,
  id: string,
  s: { by: string | null; byWorkerId: string | null; byAgentId: string | null },
  viaGrantId: string | null,
  viaGrantPersonId: string | null,
  at: Date = new Date(),
): Promise<SubscriptionRow> {
  return tx.tickerSubscription.update({
    where: { id },
    data: {
      endedAt: at, endedReason: 'UNSUBSCRIBED',
      endedBy: s.by, endedByWorkerId: s.byWorkerId, endedByAgentId: s.byAgentId,
      endedViaGrantId: viaGrantId, endedViaGrantPersonId: viaGrantPersonId,
    },
  });
}

async function changeSubscription(
  ctx: Context,
  tickerRef: string,
  workerRef: string,
  op: 'subscribe' | 'unsubscribe',
  instruction?: ActInstruction | null,
): Promise<{ subscription: SubscriptionRow | null; exclusion: ExclusionRow | null; announcement: 'POSTED' | 'FAILED' | null }> {
  const { ticker: seen, app, actor: reached } = await loadReachableTicker(ctx, tickerRef);
  const actor = withInstruction(reached, instruction);
  const target = await loadWorkerOf(ctx, app.id, workerRef);
  // #5899 lock order: wake issuance takes the App's wake-budget lock and THEN a worker row, so a worker ending its OWN
  // subscription takes the budget lock before its worker row too (inTaskWriteTx takes the acting worker's row in its
  // preamble, hence the option), and the DELETE of its outstanding wake below runs under it.
  const selfEnd = op === 'unsubscribe' && actor.kind === 'worker' && actor.workerId === target.id;
  const outcome = await writeInApp(ctx, app, actor, () => tickerNotFound(tickerRef), async (tx, txCtx, fresh): Promise<SubscribeOutcome> => {
    const t = await lockTicker(tx, seen.id);
    if (!t || t.deletedAt) throw tickerNotFound(tickerRef);
    const w = await lockWorker(tx, target.id);
    if (!w || w.appId !== fresh.id) throw workerNotFound(workerRef);
    // N2: the grant row is read FOR SHARE here, inside the write, so a revocation
    // that commits first is seen and one that comes later waits for this write.
    const grantId = await liveGrantFor(tx, fresh.id, actor);
    const grantee =
      grantId && actor.kind === 'worker'
        ? await tx.worker.findUnique({ where: { id: actor.workerId }, select: { id: true, name: true, heldByUserId: true } })
        : null;
    const decide = (manages: boolean) => decideSubscribe({
      actor: toPolicyActor(actor), manages, op,
      target: { id: w.id, heldByUserId: w.heldByUserId },
      hasGrant: grantId !== null,
      actorHeldByUserId: grantee?.heldByUserId ?? null,
    });
    const decision = decide(await managerArmAfterOwn(txCtx, fresh, actor, () => decide(false).allow));
    if (!decision.allow) {
      throw taskError(
        'SUBSCRIBE_FORBIDDEN',
        w.heldByUserId
          ? 'Only this worker\'s holder, whoever manages the App, or a worker with the may-subscribe-workers grant can do that.'
          : 'This worker is held by nobody. Only whoever manages the App, or a worker with the may-subscribe-workers grant, can do that.',
        { held: w.heldByUserId !== null },
      );
    }
    const live = await tx.tickerSubscription.findFirst({ where: { tickerId: t.id, workerId: w.id, endedAt: null } });
    // #5899: both rows are read under the ticker and worker locks above, so a committed end or subscribe is seen by
    // the next call, and two calls on one (worker, ticker) take their turns.
    const exclusion = await tx.workerTickerExclusion.findFirst({ where: { tickerId: t.id, workerId: w.id, endedAt: null } });
    const s = stamp(txCtx);
    const viaGrant = decision.authority === 'grant';
    const person = viaGrant && actor.kind === 'worker' ? actor.userId : null;
    const worker = { id: w.id, name: w.name, heldByUserId: w.heldByUserId };
    // The opt-out is the worker's OWN act (cor:agt:080:20): only a call made as that worker makes one. A holder, a
    // manager or the grant ending the worker's subscription is the other-worker authority, unchanged by this rule.
    const selfAct = actor.kind === 'worker' && actor.workerId === w.id;
    if (op === 'subscribe') {
      if (w.retiredAt) throw taskError('WORKER_RETIRED', 'A retired worker cannot be subscribed.');
      // #4234 (S11 of #4229): a SHORT_LIVED Agent's worker runs only while it holds a task and is handed no wake
      // while stopped (`isStoppedShortLived`), so its ticks would mostly never fire. Refused, after authorization so
      // the refusal discloses nothing to a caller who may not subscribe it. A plain read, no lock: a lifecycle change
      // racing this write is covered by the delivery rule, which reads the lifecycle at every dueWakes.
      // Unsubscribing stays allowed, for a subscription made before the Agent became short-lived.
      const agent = await tx.agent.findUnique({ where: { id: w.agentId }, select: { lifecycle: true } });
      if (agent?.lifecycle === 'SHORT_LIVED') {
        throw taskError(
          'TICKER_ON_SHORT_LIVED',
          'This worker\'s Agent is short-lived: it runs only while it holds a task, so a ticker could not wake it. ' +
            'Give it the work as a task instead. Nothing was changed.',
        );
      }
      // #5899: a committed subscribe never loses to an earlier end. Any successful subscribe of this worker to this
      // ticker clears the worker's opt-out (the history row stays), else the subscription would be written and then
      // suppressed in silence. Who cleared it is on the row.
      if (exclusion) {
        await tx.workerTickerExclusion.update({
          where: { id: exclusion.id },
          data: { endedAt: new Date(), endedReason: 'RESUBSCRIBED', endedBy: s.by, endedByWorkerId: s.byWorkerId, endedByAgentId: s.byAgentId },
        });
      }
      if (live) {
        if (exclusion) await recordInstructedManagerAct(tx, fresh.id, actor, 'ticker.subscribe', { tickerId: t.id, workerId: w.id });
        return { subscription: live, authority: decision.authority, changed: exclusion !== null, exclusion: null, ticker: t, worker, grantee };
      }
      const created = await tx.tickerSubscription.create({
        data: {
          tickerId: t.id, workerId: w.id,
          createdBy: s.by, createdByWorkerId: s.byWorkerId, createdByAgentId: s.byAgentId,
          viaGrantId: viaGrant ? grantId : null, viaGrantPersonId: person,
        },
      });
      await recordInstructedManagerAct(tx, fresh.id, actor, 'ticker.subscribe', { tickerId: t.id, workerId: w.id });
      return { subscription: created, authority: decision.authority, changed: true, exclusion: null, ticker: t, worker, grantee };
    }
    if (!selfAct) {
      if (!live) throw taskError('SUBSCRIPTION_NOT_FOUND', 'That worker is not subscribed to this ticker.');
      const ended = await endLiveSubscription(tx, live.id, s, viaGrant ? grantId : null, person);
      await recordInstructedManagerAct(tx, fresh.id, actor, 'ticker.unsubscribe', { tickerId: t.id, workerId: w.id });
      return { subscription: ended, authority: decision.authority, changed: true, exclusion: null, ticker: t, worker, grantee };
    }
    // #5899: a worker ending its OWN subscription. What it ends may be its own row, the role Agent's list (the mold), or both.
    if (!live && !exclusion) {
      const derived = (await resolveRoleAgentTickers(tx, fresh.id, [{ id: w.id, agentId: w.agentId, createdAt: w.createdAt }], { includeDisabled: true }))
        .some(r => r.tickerId === t.id);
      if (!derived) throw taskError('SUBSCRIPTION_NOT_FOUND', 'That worker is not subscribed to this ticker.');
    }
    // The exclusion records the subscription row this end ended (endedSubscriptionId), so a repeat answers that same row.
    const at = new Date();
    const ended = live ? await endLiveSubscription(tx, live.id, s, null, null, at) : null;
    const hadExclusion = exclusion !== null;
    const openExclusion = exclusion ?? await tx.workerTickerExclusion.create({
      data: { workerId: w.id, tickerId: t.id, createdAt: at, endedSubscriptionId: ended?.id ?? null, createdBy: s.by, createdByWorkerId: s.byWorkerId, createdByAgentId: s.byAgentId },
    });
    const answered = ended ?? (hadExclusion
      ? (openExclusion.endedSubscriptionId ? await tx.tickerSubscription.findUnique({ where: { id: openExclusion.endedSubscriptionId } }) : null)
      : null);
    // An outstanding wake of this worker may carry a tick of the ticker just ended: drop it (the budget lock is already held,
    // the one the issuing transaction takes), so it is not handed out again. Any other reason is re-derived.
    await tx.$executeRaw`DELETE FROM app_wake_reservations WHERE app_id = ${fresh.id} AND worker_id = ${w.id}`;
    // The row this end ended (again, on a repeat), or null: a role-only end has no individual row and none is invented
    // (the exclusion row is the record of the end: who, when).
    const changed = ended !== null || !hadExclusion;
    if (changed) await recordInstructedManagerAct(tx, fresh.id, actor, 'ticker.unsubscribe', { tickerId: t.id, workerId: w.id });
    return { subscription: answered, authority: decision.authority, changed, exclusion: openExclusion, ticker: t, worker, grantee };
  }, { wakeBudgetLock: selfEnd });
  // Q14 (cor:agt:080:25): a grant use is announced; best-effort, after commit.
  let announcement: 'POSTED' | 'FAILED' | null = null;
  if (outcome.authority === 'grant' && outcome.changed) {
    announcement = await announceGrantUse(ctx, app, op, outcome);
  }
  return { subscription: outcome.subscription, exclusion: outcome.exclusion, announcement };
}

/**
 * Escape what would render as markup in a team-chat line and keep it on one line.
 * An `@` is REPLACED (with the full-width sign), not backslash-escaped: the mention
 * extractor does not interpret Markdown escapes, so `\@all` is still a mention.
 * Only the deliberate target mention in `announceGrantUse` may carry a real `@`.
 */
const plainly = (s: string): string =>
  s.replace(/[\r\n]+/g, ' ').replace(/@/g, '\uFF20').replace(/([\\`*_{}[\]()#+!|<>~])/g, '\\$1').trim();

async function announceGrantUse(
  ctx: Context,
  app: TaskApp,
  op: 'subscribe' | 'unsubscribe',
  o: SubscribeOutcome,
): Promise<'POSTED' | 'FAILED'> {
  try {
    // Lazy: resolvers.teamChat imports a long chain of resolvers; same move as releaseWorker.
    const { teamChatMutations } = await import('../../../../platform/api/graphql/schema/resolvers.teamChat.js');
    // The holder is told by mentioning the worker's token, which is how a worker
    // name reaches its holder. An unheld worker (or an unaddressable name) is
    // named and mentions nobody (cor:agt:080:25, Proposed).
    const token = o.worker.heldByUserId ? mentionTokenOf(o.worker.name) : null;
    const who = token ? `@${token}` : `**${plainly(o.worker.name)}**`;
    const by = o.grantee ? `**${plainly(o.grantee.name)}**` : 'A worker';
    const verb = op === 'subscribe' ? 'subscribed' : 'unsubscribed';
    const prep = op === 'subscribe' ? 'to' : 'from';
    const body =
      `${by} used the may-subscribe-workers grant and ${verb} ${who} ${prep} the **${plainly(o.ticker.name)}** ticker ` +
      `(every ${o.ticker.cadenceSeconds}s).`;
    await teamChatMutations.createTeamChatMessage({}, { appRef: app.id, body, replyToSeq: null, sessionRef: null }, ctx);
    return 'POSTED';
  } catch (e) {
    console.warn('[tickers] grant announcement failed:', e instanceof Error ? e.message : e);
    return 'FAILED';
  }
}

/** The typed refusals of #2096's apply; the messages say what was NOT done, never another worker's or App's detail. */
function applyRefusal(e: unknown): GraphQLError | null {
  if (e instanceof GeneratedTickerLimitError) {
    return taskError(
      'TICKER_LIMIT_REACHED',
      `${e.message.replace('this cast', 'this call')} Delete a ticker, or ask whoever manages the App to raise the limit; nothing was created.`,
      { liveCap: e.liveCap, live: e.live, adding: e.adding },
    );
  }
  if (e instanceof GeneratedTickerNameTakenError) {
    return taskError('TICKER_NAME_TAKEN', `${e.message} Rename or delete that ticker and run this again; nothing was created.`, { name: e.name });
  }
  if (e instanceof GeneratedAgentNotInstalledError) {
    return taskError('WORKER_AGENT_NOT_INSTALLED', 'The Agent is no longer installed in this App, so nothing was created.', { appId: e.appId });
  }
  if (e instanceof GeneratedNameTooLongError) {
    return taskError('BAD_USER_INPUT', `${e.message} Nothing was created.`, { workerName: e.workerName });
  }
  return null;
}

const subscriptionMutations = {
  /**
   * #2096 (R97 B, R92 A): apply the Agent's CURRENT ticker templates to ONE existing worker, creating only the
   * template tickers it is missing (the repair for workers cast before the templates existed). Whoever manages the
   * App, as themselves or through their held worker on an instruction (#3321): not the worker on its own, not its holder as such, not a reportsTo chain, never an
   * impersonation or a bare App key (hrn:node:hadronmemory.com:specs:cor:agt:080:20, :33).
   *
   * Lock order, the one retireWorker and every ticker write take: the shared transaction gate (authority anchors),
   * the App ticker lock, the worker row FOR SHARE, then the Agent's template set (shared) and the installation
   * re-check inside `applyAgentTickerTemplates`. No worker-name lock: no name is allocated here. The worker's
   * liveness is re-read after its row lock (`lockWorker` filters nothing), and the manager decision is made in the
   * same transaction, so a demotion or a retirement that commits first is seen and any refusal writes nothing.
   */
  applyAgentTickerTemplates: async (_: unknown, { workerRef, instruction }: { workerRef: string; instruction?: ActInstruction | null }, ctx: Context) => {
    let id: string;
    try {
      ({ id } = await resolveWorkerRef(ctx.db, workerRef));
    } catch (e) {
      if (e instanceof WorkerNotFoundError) throw workerNotFound(workerRef);
      throw e;
    }
    const seen = await ctx.db.worker.findUnique({ where: { id }, select: { appId: true } });
    const app = seen ? await loadApp(ctx, seen.appId) : null;
    const resolved = app ? await resolveTaskActor(ctx, app) : null;
    if (!seen || !app || !resolved) throw workerNotFound(workerRef);
    const actor = withInstruction(resolved, instruction);
    try {
      return await writeInApp(ctx, app, actor, () => workerNotFound(workerRef), async (tx, txCtx, fresh) => {
        await lockAppTickers(tx, fresh.id);
        const w = await lockWorker(tx, id);
        if (!w || w.appId !== fresh.id || w.retiredAt) throw workerNotFound(workerRef);
        if (!(await actorManagesApp(txCtx, fresh, actor, actor.instructed))) {
          throw taskError('FORBIDDEN', 'Only whoever manages this App can apply an Agent\'s ticker templates to a worker.');
        }
        const r = await applyAgentTickerTemplates(tx, {
          appId: fresh.id, agentId: w.agentId, worker: { id: w.id, name: w.name }, createdBy: txCtx.userId ?? null,
        });
        if (r.created.length) await recordInstructedManagerAct(tx, fresh.id, actor, 'ticker.templates-apply', { workerId: w.id });
        const made = await tx.ticker.findMany({ where: { id: { in: r.created.map((c) => c.tickerId) } } });
        return {
          created: r.created.map((c) => ({
            ticker: made.find((t) => t.id === c.tickerId)!,
            template: { id: c.plan.templateId, name: c.plan.templateName },
            effectiveCadenceSeconds: c.plan.effectiveCadenceSeconds,
          })),
          alreadyPresent: r.alreadyPresent.map((t) => ({ id: t.id, name: t.name })),
        };
      });
    } catch (e) {
      throw applyRefusal(e) ?? e;
    }
  },

  subscribeWorker: (_: unknown, a: { tickerRef: string; workerRef: string; instruction?: ActInstruction | null }, ctx: Context) =>
    changeSubscription(ctx, a.tickerRef, a.workerRef, 'subscribe', a.instruction),
  unsubscribeWorker: (_: unknown, a: { tickerRef: string; workerRef: string; instruction?: ActInstruction | null }, ctx: Context) =>
    changeSubscription(ctx, a.tickerRef, a.workerRef, 'unsubscribe', a.instruction),
};

// ── Wake settings ─────────────────────────────────────────────────────────

const wakeAndGrantMutations = {
  setWorkerWakeSettings: async (
    _: unknown,
    { workerRef, input, instruction }: { workerRef: string; input: { mentions?: string | null; pausedUntil?: Date | string | null; clearPause?: boolean | null }; instruction?: ActInstruction | null },
    ctx: Context,
  ) => {
    const target = await workerForRead(ctx, workerRef);
    const app = await appOf(ctx, target.appId);
    const resolved = await resolveTaskActor(ctx, app);
    if (!resolved) throw workerNotFound(workerRef);
    const actor = withInstruction(resolved, instruction);
    if (input.mentions != null && !(MENTION_WAKE as readonly string[]).includes(input.mentions)) {
      throw badInput(`mentions is one of ${MENTION_WAKE.join(', ')}.`);
    }
    if (input.pausedUntil != null && input.clearPause) throw badInput('Send pausedUntil or clearPause, not both.');
    const pausedUntil = input.pausedUntil == null ? undefined : parseDate(input.pausedUntil, 'pausedUntil');
    const row = await writeInApp(ctx, app, actor, () => workerNotFound(workerRef), async (tx, txCtx, fresh) => {
      const w = await lockWorker(tx, target.id);
      if (!w || w.appId !== fresh.id) throw workerNotFound(workerRef);
      // N1: the grant is not consulted here, by construction.
      const allows = (manages: boolean) => mayChangeWakeSettings({ actor: toPolicyActor(actor), manages, target: { id: w.id, heldByUserId: w.heldByUserId } });
      if (!allows(await managerArmAfterOwn(txCtx, fresh, actor, () => allows(false)))) {
        throw taskError(
          'WAKE_SETTINGS_FORBIDDEN',
          'Only this worker, its holder, or whoever manages the App can change its wake settings.',
        );
      }
      const u = updatedStamp(txCtx);
      // #2755: clearing a pause that is still running erases when the exemption ended; keep that moment (a clear
      // of a pause that already ended, or of none, restarts nothing).
      const clearedNow = new Date();
      const prior = input.clearPause && pausedUntil === undefined
        ? await tx.workerWakeSettings.findUnique({ where: { workerId: w.id }, select: { pausedUntil: true, exemptEndedAt: true } })
        : null;
      // A pause that already expired keeps its own expiry as the end (the latest anchor wins).
      const ended = prior?.pausedUntil ? (prior.pausedUntil.getTime() > clearedNow.getTime() ? clearedNow : prior.pausedUntil) : null;
      const kept = ended && (!prior?.exemptEndedAt || prior.exemptEndedAt.getTime() < ended.getTime()) ? ended : null;
      const change = {
        ...(input.mentions != null ? { mentions: input.mentions } : {}),
        ...(pausedUntil !== undefined ? { pausedUntil } : input.clearPause ? { pausedUntil: null } : {}),
        ...(kept ? { exemptEndedAt: kept } : {}),
      };
      const was = await tx.workerWakeSettings.findUnique({ where: { workerId: w.id }, select: { mentions: true, pausedUntil: true } });
      const saved = await tx.workerWakeSettings.upsert({
        where: { workerId: w.id },
        create: { workerId: w.id, ...change, updatedBy: u.updatedBy, updatedByWorkerId: u.updatedByWorkerId, updatedByAgentId: u.updatedByAgentId },
        update: { ...change, updatedAt: new Date(), updatedBy: u.updatedBy, updatedByWorkerId: u.updatedByWorkerId, updatedByAgentId: u.updatedByAgentId },
      });
      const unchanged = input.mentions != null ? (was?.mentions ?? 'IMMEDIATE') === saved.mentions : true;
      if (!unchanged || !isDeepStrictEqual(was?.pausedUntil ?? null, saved.pausedUntil)) {
        await recordInstructedManagerAct(tx, fresh.id, actor, 'worker.wake-settings', { workerId: w.id });
      }
      return saved;
    });
    return wakeSettingsOut(target.id, row);
  },

  // ── The may-subscribe-workers grant (cor:agt:080:24) ──────────────────────

  grantApp: (_: unknown, a: { appRef: string; workerRef: string; name: string }, ctx: Context) => changeGrant(ctx, a, 'grant'),
  revokeAppGrant: (_: unknown, a: { appRef: string; workerRef: string; name: string; instruction?: ActInstruction | null }, ctx: Context) => changeGrant(ctx, a, 'revoke'),
};

export const tickerMutations = { ...crudMutations, ...subscriptionMutations, ...wakeAndGrantMutations };

async function changeGrant(
  ctx: Context,
  a: { appRef: string; workerRef: string; name: string; instruction?: ActInstruction | null },
  op: 'grant' | 'revoke',
) {
  const name: AppGrantName | undefined = GRANT_ENUM_TO_NAME[a.name];
  if (!name || !(APP_GRANT_NAMES as readonly string[]).includes(name)) throw badInput('Unknown grant name.');
  const { app, actor } = await resolveParticipatedApp(ctx, a.appRef);
  const forbidden = () => taskError('APP_GRANT_FORBIDDEN', 'Only whoever manages this App can give or revoke a grant.');
  // #3311: a worker session that is not admitted learns nothing about the grantee or the grant: admission comes first.
  if (op === 'revoke' && await callerIsWorkerSession(ctx)) await admitAppManagement(ctx, app, forbidden, a.instruction);
  const target = await loadWorkerOf(ctx, app.id, a.workerRef);
  return writeInApp(ctx, app, actor, () => taskError('APP_NOT_FOUND', 'App not found.'), async (tx, txCtx, fresh) => {
    // Given and revoked only by whoever manages the App; no grant can give or take a grant.
    let admission: ActAdmission | null = null;
    if (op === 'revoke') {
      // #3311: a person as themselves, or their held worker on a validated instruction (cor:dmo:050:12 S6, ruling
      // 0109 A); the manager predicate is the holder's, evaluated here under the App's anchors.
      // The session row is fenced before the judgement, so a session end cannot commit between it and the write.
      await lockCallerSession(tx, txCtx.sessionId);
      admission = await requireInstructedActKeepingRuns(txCtx, fresh.id, a.instruction, () => managesApp(txCtx, fresh), readActInstruction, forbidden);
    } else if (!(await actorManagesApp(txCtx, fresh, actor))) throw forbidden();
    // #3277: giving a grant is person-only (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, ruling 0099 A), so a worker
    // never gives a grant, to itself or another: the one person gate also refuses a worker session found on the session
    // row, an ambiguous actor and a run principal. Same refusal.
    if (op === 'grant') await requirePersonOnlyAct(txCtx, 'grant.give', forbidden);
    const w = await lockWorker(tx, target.id);
    if (!w || w.appId !== fresh.id) throw workerNotFound(a.workerRef);
    // With no live row there is nothing for FOR UPDATE to lock, so two first grants
    // would both insert and one would get the unique index's error. Serialize on the
    // natural key instead; the second caller then finds the first's row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`grant:${fresh.id}:${w.id}:${name}`}, 0))`;
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM app_grants
      WHERE app_id = ${fresh.id} AND grantee_worker_id = ${w.id} AND name = ${name} AND revoked_at IS NULL
      FOR UPDATE`;
    const liveId = rows[0]?.id ?? null;
    const by = txCtx.userId ?? null;
    if (op === 'grant') {
      if (w.retiredAt) throw taskError('WORKER_RETIRED', 'A grant is held by a worker that is not retired.');
      if (liveId) return tx.appGrant.findUniqueOrThrow({ where: { id: liveId } });
      return tx.appGrant.create({ data: { appId: fresh.id, granteeWorkerId: w.id, name, grantedBy: by } });
    }
    if (!liveId) throw taskError('APP_GRANT_NOT_FOUND', 'That worker does not hold this grant.');
    const ended = await tx.appGrant.update({ where: { id: liveId }, data: { revokedAt: new Date(), revokedBy: by } });
    if (admission) await appendCredentialInstructionEvent(tx, { appId: fresh.id, admission, act: 'app-grant.revoke' });
    return ended;
  }, { ...(actor.kind === 'worker' ? { lockWorkerIds: [actor.workerId] } : {}) });
}

// ── Field resolvers ───────────────────────────────────────────────────────

async function actorRef(ctx: Context, workerId: string | null, userId: string | null) {
  if (workerId) {
    const w = await ctx.db.worker.findUnique({ where: { id: workerId }, include: { app: { select: { urn: true } } } });
    if (!w) return null;
    let urn: string | null = null;
    try {
      urn = composeWorkerUrn(normalizeUrnForLookup(w.app.urn), w.slug);
    } catch {
      urn = null;
    }
    return { id: w.id, name: w.name, handle: null, urn };
  }
  if (userId) {
    const u = await ctx.db.user.findUnique({ where: { id: userId }, select: { id: true, name: true, handle: true } });
    // #5319: a person is addressed as hrn:user:<handle> (cor:urn:010:01). userUrn is null for a person with no handle
    // (or a legacy handle that is not URN-legal), so a URN that does not resolve is never emitted.
    return u ? { id: u.id, name: u.name ?? u.handle, handle: u.handle, urn: userUrn(u.handle) } : null;
  }
  return null;
}

export const tickerFieldResolvers = {
  Ticker: {
    registerTaskLoc: async (t: TickerRow, _: unknown, ctx: Context) => {
      try {
        const entry = await readTickerEntry(ctx, t.appId, t.tickCode);
        return entry.state === 'FOUND' ? entry.taskLoc : null;
      } catch { return null; }
    },
    urn: async (t: TickerRow, _: unknown, ctx: Context) => {
      const app = await ctx.db.app.findUnique({ where: { id: t.appId }, select: { urn: true } });
      if (!app) return null;
      try {
        return composeTickerUrn(normalizeUrnForLookup(app.urn), t.slug);
      } catch {
        return null;
      }
    },
    app: (t: TickerRow, _: unknown, ctx: Context) => ctx.db.app.findUnique({ where: { id: t.appId } }),
    quietHours: (t: TickerRow) => t.quietHours ?? null,
    reasons: (t: TickerRow) => enumReasons(t.reasons),
    alarmReasons: (t: TickerRow) => alarmReasonsOf(t.reasons),
    nextTickAt: (t: TickerRow) => nextTickAfter(t, new Date()),
    lastTickAt: (t: TickerRow) => {
      const k = currentTick(t, new Date());
      return k === null ? null : tickTime(t, k);
    },
    channels: async (t: TickerRow, _: unknown, ctx: Context) => {
      if (!t.channelIds.length) return [];
      // The list is not a grant: show only the channels the reader can read.
      const accessible = await getAccessibleMemoryIds(ctx);
      const rows = await ctx.db.channel.findMany({ where: { id: { in: t.channelIds }, deletedAt: null } });
      return rows.filter((c) => accessible.includes(c.memoryId));
    },
    owner: (t: TickerRow, _: unknown, ctx: Context) => actorRef(ctx, t.ownerWorkerId, t.ownerUserId),
    subscribers: async (t: TickerRow, a: { first?: number | null; after?: string | null }, ctx: Context) => {
      const take = Math.min(Math.max(a.first ?? 20, 1), 200);
      const read = async (c: Context, hostWorkers: Prisma.WorkerWhereInput | null) => {
        const rows = await c.db.tickerSubscription.findMany({
          where: { tickerId: t.id, endedAt: null, ...(hostWorkers ? { worker: hostWorkers } : {}) },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: take + 1,
          ...(a.after ? { cursor: { id: a.after }, skip: 1 } : {}),
        });
        const page = rows.slice(0, take);
        return { items: page, hasNextPage: rows.length > take, endCursor: page.length ? page[page.length - 1]!.id : null };
      };
      const key = appKeyCaller(ctx);
      if (!key) return read(ctx, null);
      // #2931 (V6): an App key sees only the subscriptions of the workers its host registers NOW. This runs after the
      // parent read's transaction and on every path to a Ticker (a subscription's ticker included), so it is a host-key
      // read of its own: judged and read in one transaction under the App's anchors, and recorded (cor:agt:070:07), a
      // refusal with its code. A key with no live host:operate, another App's key, or an MCP connection sees none.
      const none = { items: [], hasNextPage: false, endCursor: null };
      try {
        return await hostKeyRead(ctx, key, async () => {
          if (ctx.transport === 'mcp' || key.appId !== t.appId) throw tickerNotFound(t.id);
          const out = await inHostKeyTickerReadTx(ctx, t.appId, () => { throw tickerNotFound(t.id); },
            (c, app, hostId) => read(c, hostWorkersWhere(app.id, hostId)));
          return { out, count: out.items.length };
        });
      } catch (e) {
        if (e instanceof GraphQLError && e.extensions?.code === 'TICKER_NOT_FOUND') return none;
        throw e;
      }
    },
  },

  WorkerTickerExclusion: {
    ticker: (e: ExclusionRow, _: unknown, ctx: Context) => ctx.db.ticker.findUnique({ where: { id: e.tickerId } }),
    worker: (e: ExclusionRow, _: unknown, ctx: Context) => ctx.db.worker.findUnique({ where: { id: e.workerId } }),
  },

  TickerSubscription: {
    ticker: (s: SubscriptionRow, _: unknown, ctx: Context) => ctx.db.ticker.findUnique({ where: { id: s.tickerId } }),
    worker: (s: SubscriptionRow, _: unknown, ctx: Context) => ctx.db.worker.findUnique({ where: { id: s.workerId } }),
    createdBy: (s: SubscriptionRow, _: unknown, ctx: Context) => actorRef(ctx, s.createdByWorkerId, s.createdBy),
    viaGrant: (s: SubscriptionRow) => s.viaGrantId !== null,
  },

  WorkerWakeSettings: {
    worker: (w: { workerId: string }, _: unknown, ctx: Context) => ctx.db.worker.findUnique({ where: { id: w.workerId } }),
    subscriptions: (w: { workerId: string }, _: unknown, ctx: Context) =>
      ctx.db.tickerSubscription.findMany({
        where: { workerId: w.workerId, endedAt: null, ticker: { deletedAt: null } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    // The fastest live subscription on an enabled ticker; null when there is none.
    effectiveCadenceSeconds: async (w: { workerId: string }, _: unknown, ctx: Context) => {
      const fastest = await ctx.db.ticker.aggregate({
        _min: { cadenceSeconds: true },
        where: { deletedAt: null, enabled: true, subscriptions: { some: { workerId: w.workerId, endedAt: null } } },
      });
      return fastest._min.cadenceSeconds ?? null;
    },
    dormant: async (w: { workerId: string }, _: unknown, ctx: Context) => {
      const worker = await ctx.db.worker.findUnique({ where: { id: w.workerId }, select: { app: { select: { sessionDormancyDays: true } } } });
      if (!worker) return false;
      const now = new Date();
      const activity = await loadWorkersActivity(ctx, [w.workerId], now);
      return isWorkerDormant(activity.get(w.workerId)?.lastActiveAt, worker.app.sessionDormancyDays, now);
    },
  },

  AppGrant: {
    app: (g: { appId: string }, _: unknown, ctx: Context) => ctx.db.app.findUnique({ where: { id: g.appId } }),
    worker: (g: { granteeWorkerId: string }, _: unknown, ctx: Context) => ctx.db.worker.findUnique({ where: { id: g.granteeWorkerId } }),
    name: (g: { name: string }) => GRANT_NAME_TO_ENUM[g.name as AppGrantName] ?? null,
  },
};
