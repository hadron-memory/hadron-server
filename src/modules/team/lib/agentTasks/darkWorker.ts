/**
 * #2755 — the dark-worker alarm (cor:agt:100:06, Proposed; the deferred "alarm on OVERDUE" of cor:agt:100:03).
 *
 * A worker goes dark when its check status is OVERDUE, or when a wake due to it has gone unacknowledged for longer
 * than the App's `darkAlarmWindowSeconds`. Then the platform raises ONE task-less alarm for it per episode, across
 * both reasons, and tells its reporting line, nearest first. The stall evaluator's pass calls `evaluateDarkWorkers`.
 *
 * EPISODES. The alarm stream is append-only (a trigger), so the end of an episode cannot be written on the alarm:
 * it lives in `dark_worker_episodes`, whose partial unique index admits one OPEN row per worker. An episode opens on
 * the first pass that sees either condition and ends on the first pass that sees both cleared, so a worker that
 * checks again but still has an unacknowledged wake stays in its episode (no second alarm). Two passes, or two
 * instances, race for the one open row: the loser's transaction rolls back and raises nothing.
 *
 * HELD (#5735, R7): while every host registration listing a worker has an open host-delivery alarm, its episode and
 * alarm are recorded with no post and no wake (`held_at`); see ./hostDelivery.ts.
 *
 * EXCEPTIONS (cor:agt:050:26's, kept): a worker with no live session (NO_SESSION), a retired worker, a worker of a
 * dead App, and one that is PENDING because its team is paused, it is paused or stopped
 * (a `pause` / `halt` stop signal). `NO_TASK` exempts the OVERDUE trigger by itself (such a worker is never OVERDUE)
 * and does NOT exempt the unacknowledged-wake trigger.
 *
 * ACTIVE SESSION (#2813, Proposed with the rule): the unacknowledged-wake trigger is also exempt for a worker whose live
 * session shows activity inside the window (`activeInsideWindow`). The deliverer types a wake only into an idle composer,
 * so a worker in one long turn ages its wake past the window while working; "doesn't respond" reads as "shows no
 * activity". The OVERDUE trigger is not touched. ACCEPTED LIMIT: a worker that stays continuously active while its
 * deliverer never types its wake is not alarmed by this trigger; that is a stuck delivery (cor:agt:050:26, not built,
 * hadron-server#2021), which this alarm does not claim to cover.
 */

import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { loadLastEventBySession, recentlyTouchedFilter, sessionActivityAt, toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { loadWorkerCheckStatuses, type WorkerCheckStatus } from '../../../platform/lib/workerCheckStatus.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { computeDueWakes, type DueWakeOut } from '../tickers/dueWakes.js';
import { LEAD_CADENCE_EVENT_TYPE, LEGACY_LEAD_CADENCE_EVENT_TYPE, RELAUNCH_STUCK_EVENT_TYPE, type AlarmChain } from '../../../proj/lib/agentTasks/events.js';
import { darkAlarmChain } from '../../../proj/lib/agentTasks/alarmChain.js';
import { isSerializationFailure } from '../../../../shared/lib/agentTasks/serializationFailure.js';
import { isWorkerHeld, markHeldDarkEpisodes, releaseHeldDarkEpisodes } from './hostDelivery.js';

// #3539: `darkAlarmChain` moved to a leaf so postLimit does not reach this module; the old name stays exported from here.
export { darkAlarmChain };

export const DARK_WORKER_EVENT_TYPE = 'alarm.dark-worker';
export type DarkReason = 'overdue' | 'wake-unacked';

/** The PENDING reasons that exempt a worker from every trigger (`NO_TASK` is not one of them). */
export const EXEMPT_PENDING = new Set(['TEAM_PAUSED', 'PAUSED', 'STOPPED']);

type DarkWorker = { workerId: string; reason: DarkReason; status: WorkerCheckStatus; oldestWakeAgeSeconds: number | null };

/**
 * The workers of one App that are dark now, with the reason that would open an episode (OVERDUE first), and the
 * evidence: the last check and the age of the oldest wake left unacknowledged past the window.
 */
async function darkWorkersOf(
  db: PrismaClient,
  app: { id: string; organizationId: string | null; ownerUserId: string | null; deliveryDarkAlarmWindowSeconds: number },
  now: Date,
): Promise<Map<string, DarkWorker>> {
  const workers = await db.worker.findMany({ where: { appId: app.id, retiredAt: null }, select: { id: true } });
  const out = new Map<string, DarkWorker>();
  if (workers.length === 0) return out;
  // Dynamic: resolvers.teamChat imports modules that import this one.
  const { locateTeamChatChannel } = await import('../../../platform/api/graphql/schema/resolvers.teamChat.js');
  const channel = await locateTeamChatChannel({ db } as Context, app.id);
  const statuses = await loadWorkerCheckStatuses(db, { appId: app.id, teamChannelId: channel?.channelId ?? null, workerIds: workers.map((w) => w.id), now });
  const eligible = new Map<string, WorkerCheckStatus>();
  for (const [workerId, status] of statuses) {
    if (status.status === 'NO_SESSION') continue;
    if (status.status === 'PENDING' && status.pendingReason && EXEMPT_PENDING.has(status.pendingReason)) continue;
    eligible.set(workerId, status);
  }
  if (eligible.size === 0) return out;
  const wakeAges = await unackedWakeAges(db, app, new Map([...eligible].map(([id, s]) => [id, s.resumedAt])), app.deliveryDarkAlarmWindowSeconds, now);
  // Only a worker that would be dark by the wake alone needs its activity read; OVERDUE is decided without it.
  const active = await activeInsideWindow(
    db,
    [...eligible].filter(([id, s]) => s.status !== 'OVERDUE' && wakeAges.has(id)).map(([id]) => id),
    app.deliveryDarkAlarmWindowSeconds,
    now,
  );
  for (const [workerId, status] of eligible) {
    const oldestWakeAgeSeconds = wakeAges.get(workerId) ?? null;
    if (status.status === 'OVERDUE') out.set(workerId, { workerId, reason: 'overdue', status, oldestWakeAgeSeconds });
    else if (oldestWakeAgeSeconds !== null && !active.has(workerId)) out.set(workerId, { workerId, reason: 'wake-unacked', status, oldestWakeAgeSeconds });
  }
  return out;
}

/**
 * #2813: the workers among `workerIds` with a LIVE session driven inside the window, i.e. whose `sessionActivityAt` (the
 * platform's one derivation: startedAt, the heartbeat, the latest counted UsageEvent) is LATER than `now - window`, so a
 * worker last active exactly one window ago is no longer exempt. Only a LIVE session counts: the query takes
 * unended, undeleted rows that are inside their hard expiry and their idle window (`recentlyTouchedFilter`, the
 * prefilter `isSessionLive` agrees with row for row, cor:agt:020:11), and anything active inside this shorter window
 * is inside the idle one. Only the worker's own driving writes those inputs: a host key writes no session (cor:agt:070:04) and
 * the deliverer's `dueWakes` read and `acknowledgeWakes` touch none of them, so the delivery side cannot hide a dark worker.
 */
export async function activeInsideWindow(db: PrismaClient, workerIds: string[], windowSeconds: number, now: Date): Promise<Set<string>> {
  const out = new Set<string>();
  if (workerIds.length === 0) return out;
  const sessions = await db.session.findMany({
    where: { workerId: { in: workerIds }, endedAt: null, deletedAt: null, ...recentlyTouchedFilter(now) },
    select: { id: true, workerId: true, type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true },
  });
  const lastEvents = await loadLastEventBySession(db as never, sessions.map((s) => s.id));
  const since = now.getTime() - windowSeconds * 1000;
  for (const s of sessions) {
    if (!s.workerId || out.has(s.workerId)) continue;
    if (sessionActivityAt(s, lastEvents.get(s.id)).getTime() > since) out.add(s.workerId);
  }
  return out;
}

/**
 * The age, in seconds, of each worker's oldest due wake, for the workers whose wake is older than `windowSeconds`. Time
 * before a worker's `resumedAt` (a pause, team pause or stop that ended, or a new session) is exempt and never counts:
 * the age runs from the later of the wake's anchor and that moment, so a worker that comes back is not alarmed at once. A READ-ONLY
 * preview of `computeDueWakes` as a manager of the App (the wake derivation is not duplicated here), so nothing is
 * reserved or charged. A wake is "due and unacknowledged" for as long as it is still derived: an acknowledgement moves
 * the marks that make it due. Only the wake's own anchor counts, never the delivery floor or the batching window.
 */
export async function unackedWakeAges(
  db: PrismaClient,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
  resumedAtOf: Map<string, Date | null>,
  windowSeconds: number,
  now: Date,
  floorAt: Date | null = null,
  /** #5735: which wakes count, and a further floor on one wake's age; null leaves the wake out. Default: every wake. */
  counts: (wake: DueWakeOut) => { floorAt: Date | null } | null = () => ({ floorAt: null }),
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (resumedAtOf.size === 0) return out;
  let after: string | null = null;
  for (;;) {
    const page = await computeDueWakes({
      ctx: { db, roles: [] } as unknown as Context,
      app,
      reader: { manager: true, userId: null },
      requester: { userId: 'platform' },
      // Only the asked workers are derived (#5735 judges one host's inside its opening transaction).
      workerIds: [...resumedAtOf.keys()],
      first: 200,
      after,
      now,
      preview: true,
    });
    for (const wake of page.wakes) {
      if (!resumedAtOf.has(wake.workerId)) continue;
      const counted = counts(wake);
      if (!counted) continue;
      // #4531: `floorAt` is a floor on every wake's age, e.g. the end of an evaluator gap (cor:agt:050:32); null for none.
      const startedAt = Math.max(wake.timing.anchorAt.getTime(), resumedAtOf.get(wake.workerId)?.getTime() ?? -Infinity, floorAt?.getTime() ?? -Infinity, counted.floorAt?.getTime() ?? -Infinity);
      const ageSeconds = Math.floor((now.getTime() - startedAt) / 1000);
      if (ageSeconds > windowSeconds) out.set(wake.workerId, Math.max(ageSeconds, out.get(wake.workerId) ?? 0));
    }
    if (!page.nextAfter) return out;
    after = page.nextAfter;
  }
}

/** One party of an alarm chain as stored (#5867: shared by the alarms that copied it). */
export const partyJson = (p: AlarmChain[number]): Prisma.InputJsonObject =>
  p.workerId ? { workerId: p.workerId } : { userId: p.userId as string, ...(p.via ? { via: p.via } : {}) };

/** Open one episode and raise its alarm, in one transaction. Null when the worker already has an open episode. */
async function raise(db: PrismaClient, app: { id: string; organizationId: string | null; ownerUserId: string | null }, dark: DarkWorker, windowMs: number, now: Date): Promise<string | null> {
  let chainEmpty = false;
  try {
    const eventId = await db.$transaction(async (tx) => {
      // #3774: fence uninstallApp / deleteApp. They hold `apps FOR UPDATE`, so this share lock waits for one in flight and then
      // sees its commit; a pass that listed the App as installed before the uninstall must not open an episode after it (nothing
      // would close it: later sweeps skip the App).
      const live = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM apps WHERE id = ${app.id} AND deleted_at IS NULL AND uninstalled_at IS NULL FOR SHARE`;
      if (live.length === 0) return null;
      const chain = await darkAlarmChain(tx, app, dark.workerId);
      chainEmpty = chain.length === 0;
      const eventId = generateId();
      const payload: Prisma.InputJsonObject = {
        reason: dark.reason,
        windowMinutes: windowMs / 60_000,
        lastCheckedAt: dark.status.lastCheckedAt ? dark.status.lastCheckedAt.toISOString() : null,
        oldestWakeAgeSeconds: dark.oldestWakeAgeSeconds,
      };
      await tx.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
        VALUES (${eventId}, ${app.id}, ${DARK_WORKER_EVENT_TYPE}, NULL, ${dark.workerId}, 'alarm', ${JSON.stringify(chain.map(partyJson))}::jsonb,
                ${JSON.stringify(payload)}::jsonb, ${toNaiveUtc(now)}::timestamp, NULL)`;
      // The one-open-episode-per-worker index decides a race: the loser's insert fails and this transaction rolls back.
      await tx.darkWorkerEpisode.create({ data: { appId: app.id, workerId: dark.workerId, eventId, reason: dark.reason, openedAt: now } });
      // #5735 (R7): a worker every one of whose hosts has an open delivery alarm is recorded and nobody is woken; the
      // release restarts the chain.
      const held = await isWorkerHeld(tx, app.id, dark.workerId);
      if (held) await tx.darkWorkerEpisode.updateMany({ where: { eventId }, data: { heldAt: now } });
      // cor:agt:050:19 — the nearest owner is woken now; owner i falls due i windows later, unless acknowledged first.
      await tx.agentTeamAlarmSchedule.createMany({
        data: chain.map((_, i) => ({ eventId, chainIndex: i, dueAt: new Date(now.getTime() + i * windowMs), wokenAt: i === 0 && !held ? now : null })),
      });
      return eventId;
      // SERIALIZABLE like `raiseStallAlarm`: the chain names manager users, sealed, and `mergeUsers` refuses to merge an
      // account named in an open alarm. A raise racing a merge is a read-write cycle Postgres aborts on one side.
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (eventId === null) return null; // the App is no longer installed
    // #2807: with no reporting line and no manager the alarm opens and nobody is woken. The alarm stays readable as it
    // is; this one line, once per raised episode and after the commit, is how an operator learns of it. Ids only.
    if (chainEmpty) console.warn(JSON.stringify({ event: 'dark_worker.chain_empty', appId: app.id, workerId: dark.workerId, eventId }));
    return eventId;
  } catch (err) {
    if (isSerializationFailure(err)) return null; // lost a race (another pass, or a merge): the next pass decides again
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null; // another pass opened it
    throw err;
  }
}

const REASON_WORDS: Record<string, string> = { overdue: 'overdue', 'wake-unacked': 'wake unacknowledged' };

/**
 * The platform's ONE team-channel post per episode (H2, held on Holger): it names the worker and the reason and nothing
 * else, and it carries no mention. The evidence stays on the alarm. The post is claimed in the append's own transaction
 * (`notice_posted_at`, set once), so two passes post once; an open episode whose post failed or found no live chat is
 * retried on the next pass. An episode that has ended never posts late.
 */
async function postEpisodeNotices(db: PrismaClient, appId: string, now: Date): Promise<void> {
  const open = await db.darkWorkerEpisode.findMany({
    where: { appId, endedAt: null, noticePostedAt: null, heldAt: null },
    select: { id: true, reason: true, workerId: true, worker: { select: { name: true } } },
  });
  if (open.length === 0) return;
  // Lazy: resolvers.teamChat imports a long chain of resolvers.
  const { postSystemNotice } = await import('../../../platform/api/graphql/schema/resolvers.teamChat.js');
  for (const e of open) {
    try {
      await postSystemNotice(db, appId, `${e.worker.name} has gone dark (${REASON_WORDS[e.reason] ?? e.reason}).`, async (tx) => {
        // #5735 (R7): judged again in the claim, so a host alarm committed since the list holds this notice.
        if (await isWorkerHeld(tx, appId, e.workerId)) return false;
        return (await tx.darkWorkerEpisode.updateMany({ where: { id: e.id, endedAt: null, noticePostedAt: null, heldAt: null }, data: { noticePostedAt: now } })).count > 0;
      });
    } catch (err) {
      console.error(`[dark-worker] posting the notice for episode ${e.id} failed:`, err);
    }
  }
}

/**
 * One pass: end the open episodes whose conditions have cleared, and open one for each dark worker that has none.
 * Returns the ids of the alarms this pass raised.
 */
export async function evaluateDarkWorkers(db: PrismaClient, now = new Date()): Promise<string[]> {
  const raised: string[] = [];
  const apps = await db.app.findMany({
    where: { deletedAt: null, uninstalledAt: null },
    select: { id: true, organizationId: true, ownerUserId: true, deliveryDarkAlarmWindowSeconds: true },
  });
  for (const app of apps) {
    try {
      // The open episodes are read BEFORE the conditions are derived. Read after, a pass that derived "clear" could meet an
      // episode a concurrent pass opened since, and end it on its older snapshot; read before, it can end only an episode
      // that existed when its own derivation began, so a newer one is left to the pass that opened it.
      const open = await db.darkWorkerEpisode.findMany({ where: { appId: app.id, endedAt: null }, select: { id: true, workerId: true, openedAt: true } });
      const dark = await darkWorkersOf(db, app, now);
      const openWorkers = new Set(open.map((e) => e.workerId));
      // One worker's failure (a fence or CHECK refusal, say) must not stop the App's other workers or its notices.
      for (const e of open) {
        if (dark.has(e.workerId)) continue;
        try {
          // Never before the open: another instance's clock may run behind, and the row's CHECK needs ended >= opened.
          const endedAt = e.openedAt > now ? e.openedAt : now;
          await db.darkWorkerEpisode.updateMany({ where: { id: e.id, endedAt: null }, data: { endedAt } });
        } catch (err) {
          console.error(`[dark-worker] ending episode ${e.id} failed:`, err);
        }
      }
      for (const d of dark.values()) {
        if (openWorkers.has(d.workerId)) continue;
        try {
          const id = await raise(db, app, d, app.deliveryDarkAlarmWindowSeconds * 1000, now);
          if (id) raised.push(id);
        } catch (err) {
          console.error(`[dark-worker] raising the alarm for worker ${d.workerId} failed:`, err);
        }
      }
      // #5735 (R7): hold what a host alarm now covers, release what it no longer does (after the cleared episodes ended,
      // so only a worker still dark is released and told).
      await markHeldDarkEpisodes(db, app.id, now);
      await releaseHeldDarkEpisodes(db, app.id, app.deliveryDarkAlarmWindowSeconds * 1000, now);
      await postEpisodeNotices(db, app.id, now);
    } catch (err) {
      console.error(`[dark-worker] evaluating App ${app.id} failed:`, err);
    }
  }
  return raised;
}

/** The evidence a dark-worker alarm carries beyond its reason: shown only to a reader of the worker's internals. */
const EVIDENCE_KEYS: Record<string, readonly string[]> = {
  'alarm.dark-worker': ['lastCheckedAt', 'oldestWakeAgeSeconds'],
  // #5735: when the host last acknowledged, how many workers wait and for how long; the episode start can equal the first.
  'alarm.host-delivery': ['episodeStart', 'lastAcknowledgedAt', 'overdueWorkerCount', 'oldestWakeAgeSeconds'],
  // #2763: when the lead last assigned and how many workers under it were free describe the team's internals.
  [LEAD_CADENCE_EVENT_TYPE]: ['lastAssignedAt', 'freeWorkerCount'],
  [LEGACY_LEAD_CADENCE_EVENT_TYPE]: ['lastAssignedAt', 'freeWorkerCount'],
  // #5704: what the host reported it could not do, and why, describes the worker's internals; the limit is for everyone.
  [RELAUNCH_STUCK_EVENT_TYPE]: ['repair', 'repairReason'],
};

/**
 * An event's payload as one reader may see it. Every event but a dark-worker alarm is returned as written; a
 * dark-worker alarm keeps its `reason` and window for everyone who may read the alarm, and its evidence (the last
 * check, the oldest unacknowledged wake's age) only for a reader of the worker's internals (cor:agt:100:06, Proposed).
 */
export async function eventPayloadFor(
  e: { type: string; appId: string; payload: unknown },
  ctx: Context,
): Promise<unknown> {
  const evidence = EVIDENCE_KEYS[e.type];
  if (!evidence || !e.payload || typeof e.payload !== 'object') return e.payload;
  // Lazy: resolvers.worker imports a long chain of resolvers.
  const { maySeeWorkerInternals } = await import('../../../platform/api/graphql/schema/resolvers.worker.js');
  if (await maySeeWorkerInternals(ctx, e.appId)) return e.payload;
  const rest: Record<string, unknown> = { ...(e.payload as Record<string, unknown>) };
  for (const k of evidence) delete rest[k];
  return rest;
}
