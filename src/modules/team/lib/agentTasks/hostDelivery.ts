/**
 * #5735 — the host-delivery alarm (Proposed section beside hrn:node:hadronmemory.com:specs:cor:agt:070:11; Holger R6 and
 * R7 of 2026-12-01). When a host stops delivering, no per-worker notice says so: the platform raises ONE task-less,
 * workerless `alarm.host-delivery` per (App, host) episode, and records one `host.delivery-recovered` when the host
 * acknowledges again. The stall evaluator's pass calls {@link evaluateHostDelivery}; the acknowledgement doors call
 * {@link recordHostDeliveryAck} in their own transaction.
 *
 * OPEN: at least one COUNTED wake of a worker the host's registration lists (live or lapsed) is older than the App's
 * window, and the host has acknowledged no delivery inside it. A wake's age is the dark-worker alarm's
 * (`unackedWakeAges`: from its anchor, never before the worker resumed, never before the end of an evaluator gap), with
 * that alarm's exemptions, including a worker whose live session was active inside the window. A wake withheld by the
 * App's daily wake budget is not counted. Judged in the pass and again inside the opening transaction, which holds the
 * App's wake-budget lock: every acknowledgement takes that lock first, so the two serialize.
 *
 * SILENCE is counted from the later of the host's last accepted delivery acknowledgement and the moment the platform
 * started watching it: `host_delivery_acks.watched_since` (seeded for the hosts that existed at deploy, whose earlier
 * acknowledgements nothing recorded), else the registration's `registeredAt`. So neither a deploy nor a new host alarms
 * before it has had a whole window to acknowledge.
 *
 * END: the host's next accepted acknowledgement (with the one recovery event, in that transaction), or, with no recovery
 * event, the App leaving the live set, the host being removed, or its registration listing no unretired worker. Nothing
 * else ends it, so a host that stays broken does not alarm again and again.
 *
 * HELD NOTICES (R7): a worker every one of whose host registrations has an open episode is HELD ({@link heldWorkerSql}):
 * its dark-worker alarm is recorded, with no team-chat post and no owner woken, until it is released.
 */

import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { appManagerUserIds } from '../../../platform/lib/auth/appManagement.js';
import { generateId } from '../../../../shared/lib/id.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { loadWorkerCheckStatuses } from '../../../platform/lib/workerCheckStatus.js';
import { defaultWakeBudget } from '../tickers/dueWakes.js';
import { WAKE_PROOF_MAX_AGE_MS } from '../tickers/wakeProof.js';
import { activeInsideWindow, EXEMPT_PENDING, unackedWakeAges } from './darkWorker.js';
import { loadLastGapEnd } from '../../../proj/lib/agentTasks/stallGap.js';
import { isSerializationFailure } from '../../../../shared/lib/agentTasks/serializationFailure.js';

export const HOST_DELIVERY_EVENT_TYPE = 'alarm.host-delivery';
export const HOST_DELIVERY_RECOVERED_EVENT_TYPE = 'host.delivery-recovered';

type Tx = Prisma.TransactionClient;
type AppRow = { id: string; organizationId: string | null; ownerUserId: string | null; deliveryHostAlarmWindowSeconds: number };

/**
 * SQL predicate: is the worker `workerExpr` of the App `appExpr` HELD (R7)? Some registration of a host that has not been
 * removed lists it, and every such registration's host has an open host-delivery episode.
 */
export function heldWorkerSql(appExpr: Prisma.Sql, workerExpr: Prisma.Sql): Prisma.Sql {
  const listing = Prisma.sql`
    FROM host_registration_workers hw JOIN host_registrations hr ON hr.id = hw.registration_id
    WHERE hr.app_id = ${appExpr} AND hw.worker_id = ${workerExpr}
      AND NOT EXISTS (SELECT 1 FROM agent_team_hosts th WHERE th.app_id = hr.app_id AND th.host_id = hr.host_id AND th.removed_at IS NOT NULL)`;
  return Prisma.sql`(EXISTS (SELECT 1 ${listing}) AND NOT EXISTS (SELECT 1 ${listing}
      AND NOT EXISTS (SELECT 1 FROM host_delivery_episodes he WHERE he.app_id = hr.app_id AND he.host_id = hr.host_id AND he.ended_at IS NULL)))`;
}

/** Is this worker held now? */
export async function isWorkerHeld(db: Tx | PrismaClient, appId: string, workerId: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ held: boolean }[]>`SELECT ${heldWorkerSql(Prisma.sql`${appId}`, Prisma.sql`${workerId}`)} AS held`;
  return row?.held === true;
}

/** Mark every open dark-worker episode of a held worker of the App, once (`held_at` stays until the release). */
export async function markHeldDarkEpisodes(db: Tx | PrismaClient, appId: string, now: Date): Promise<void> {
  await db.$executeRaw`
    UPDATE dark_worker_episodes d SET held_at = ${toNaiveUtc(now)}::timestamp
    WHERE d.app_id = ${appId} AND d.ended_at IS NULL AND d.held_at IS NULL
      AND ${heldWorkerSql(Prisma.sql`d.app_id`, Prisma.sql`d.worker_id`)}`;
}

/**
 * Release the open dark-worker episodes that were held and no longer are: their chain runs from `now`, not from the raise.
 * An owner never woken falls due at `now` + its position × the window; where the chain had already started, the owner
 * after the last one woken falls due one window after the release. The episode's one post follows in the dark pass.
 */
export async function releaseHeldDarkEpisodes(db: PrismaClient, appId: string, windowMs: number, now: Date): Promise<void> {
  const held = await db.$queryRaw<{ id: string; eventId: string }[]>`
    SELECT d.id, d.event_id AS "eventId" FROM dark_worker_episodes d
    WHERE d.app_id = ${appId} AND d.ended_at IS NULL AND d.held_at IS NOT NULL
      AND NOT ${heldWorkerSql(Prisma.sql`d.app_id`, Prisma.sql`d.worker_id`)}`;
  for (const e of held) {
    await db.$transaction(async (tx) => {
      // The guard: only the call that clears the mark reschedules.
      const cleared = await tx.darkWorkerEpisode.updateMany({ where: { id: e.id, endedAt: null, heldAt: { not: null } }, data: { heldAt: null } });
      if (cleared.count === 0) return;
      await tx.$executeRaw`
        UPDATE agent_team_alarm_schedule s
        SET due_at = ${toNaiveUtc(now)}::timestamp + make_interval(secs => ${windowMs / 1000}::double precision
              * (s.chain_index - COALESCE((SELECT max(x.chain_index) FROM agent_team_alarm_schedule x WHERE x.event_id = s.event_id AND x.woken_at IS NOT NULL), 0)))
        WHERE s.event_id = ${e.eventId} AND s.woken_at IS NULL AND s.ended_at IS NULL`;
    });
  }
}

/**
 * The host acknowledged a delivery: called by an acknowledgement door INSIDE its transaction, after it accepted at least
 * one proof from a key bound to `hostId`. Takes the App's wake-budget lock itself (the doors hold it already). Records the time and, if the host has an
 * open episode, ends it and writes its one recovery event.
 */
export async function recordHostDeliveryAck(tx: Tx, appId: string, hostId: string, now: Date): Promise<void> {
  // The lock every acknowledgement door already holds (re-entrant): taken here too, so this function's serialization with
  // `raise` does not depend on its caller.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wakebudget:' + appId}, 0))`;
  const at = toNaiveUtc(now);
  await tx.$executeRaw`
    INSERT INTO host_delivery_acks (app_id, host_id, watched_since, last_acked_at)
    VALUES (${appId}, ${hostId}, ${at}::timestamp, ${at}::timestamp)
    ON CONFLICT (app_id, host_id) DO UPDATE SET last_acked_at = GREATEST(host_delivery_acks.last_acked_at, EXCLUDED.last_acked_at)`;
  const [open] = await tx.$queryRaw<{ id: string; openedAt: Date }[]>`
    SELECT id, opened_at AS "openedAt" FROM host_delivery_episodes
    WHERE app_id = ${appId} AND host_id = ${hostId} AND ended_at IS NULL FOR UPDATE`;
  if (!open) return;
  const endedAt = open.openedAt > now ? open.openedAt : now;
  const eventId = generateId();
  await tx.$executeRaw`
    INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
    VALUES (${eventId}, ${appId}, ${HOST_DELIVERY_RECOVERED_EVENT_TYPE}, NULL, NULL, NULL, NULL,
            ${JSON.stringify({ hostId })}::jsonb, ${toNaiveUtc(endedAt)}::timestamp, NULL)`;
  await tx.hostDeliveryEpisode.update({ where: { id: open.id }, data: { endedAt, recoveredEventId: eventId } });
}

/** The registrations of an App's hosts that have not been removed, with their unretired workers and silence clock. */
type HostView = { hostId: string; workerIds: string[]; lastAckedAt: Date | null; silentSince: Date };

async function loadHosts(db: Tx, appId: string, hostId?: string): Promise<HostView[]> {
  const rows = await db.$queryRaw<{ hostId: string; registeredAt: Date; watchedSince: Date | null; lastAckedAt: Date | null; workerIds: string[] }[]>`
    SELECT r.host_id AS "hostId", r.registered_at AS "registeredAt", a.watched_since AS "watchedSince", a.last_acked_at AS "lastAckedAt",
           array_agg(w.id ORDER BY w.id) AS "workerIds"
    FROM host_registrations r
    JOIN host_registration_workers rw ON rw.registration_id = r.id
    JOIN workers w ON w.id = rw.worker_id AND w.app_id = r.app_id AND w.retired_at IS NULL
    LEFT JOIN host_delivery_acks a ON a.app_id = r.app_id AND a.host_id = r.host_id
    WHERE r.app_id = ${appId} ${hostId === undefined ? Prisma.empty : Prisma.sql`AND r.host_id = ${hostId}`}
      AND NOT EXISTS (SELECT 1 FROM agent_team_hosts th WHERE th.app_id = r.app_id AND th.host_id = r.host_id AND th.removed_at IS NOT NULL)
    GROUP BY r.host_id, r.registered_at, a.watched_since, a.last_acked_at
    ORDER BY r.host_id`;
  return rows.map((r) => {
    const watched = r.watchedSince ?? r.registeredAt;
    return {
      hostId: r.hostId,
      workerIds: r.workerIds,
      lastAckedAt: r.lastAckedAt,
      silentSince: r.lastAckedAt && r.lastAckedAt > watched ? r.lastAckedAt : watched,
    };
  });
}

const silentPast = (host: HostView, windowSeconds: number, now: Date) => now.getTime() - host.silentSince.getTime() >= windowSeconds * 1000;

/**
 * The age in seconds of each worker's oldest COUNTED wake older than the window. The dark-worker alarm's reading
 * (eligibility, `unackedWakeAges`, the active-session exemption), over `workerIds`, with the daily budget applied: a
 * wake that holds no reservation, is not budget-exempt and finds no free slot is withheld, and so not counted. On the day
 * after a spent budget, no such wake's age starts before this UTC day: the time it was withheld is not the host's.
 */
async function countedWakeAges(db: PrismaClient, app: AppRow, workerIds: string[], now: Date): Promise<Map<string, number>> {
  const windowSeconds = app.deliveryHostAlarmWindowSeconds;
  // Dynamic: resolvers.teamChat imports modules that import this one.
  const { locateTeamChatChannel } = await import('../../../platform/api/graphql/schema/resolvers.teamChat.js');
  const channel = await locateTeamChatChannel({ db } as Context, app.id);
  const statuses = await loadWorkerCheckStatuses(db, { appId: app.id, teamChannelId: channel?.channelId ?? null, workerIds, now });
  const resumedAt = new Map<string, Date | null>();
  for (const [workerId, status] of statuses) {
    if (status.status === 'NO_SESSION') continue;
    if (status.status === 'PENDING' && status.pendingReason && EXEMPT_PENDING.has(status.pendingReason)) continue;
    resumedAt.set(workerId, status.resumedAt);
  }
  if (resumedAt.size === 0) return new Map();

  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [settings, today, yesterday, reservations, roster] = await Promise.all([
    db.app.findUniqueOrThrow({ where: { id: app.id }, select: { wakeDailyBudget: true, tickerSelfSubscribeCadenceSeconds: true } }),
    db.appWakeDay.findUnique({ where: { appId_day: { appId: app.id, day } } }),
    db.appWakeDay.findUnique({ where: { appId_day: { appId: app.id, day: new Date(day.getTime() - 86_400_000) } } }),
    db.$queryRaw<{ workerId: string }[]>`SELECT worker_id AS "workerId" FROM app_wake_reservations
      WHERE app_id = ${app.id} AND reserved_at > ${toNaiveUtc(new Date(now.getTime() - WAKE_PROOF_MAX_AGE_MS))}::timestamp`,
    db.worker.count({ where: { appId: app.id, retiredAt: null } }),
  ]);
  const budget = settings.wakeDailyBudget ?? defaultWakeBudget(roster, settings.tickerSelfSubscribeCadenceSeconds);
  const reserved = new Set(reservations.map((r) => r.workerId));
  const slotFree = (today?.wakes ?? 0) + reserved.size < budget;
  const spentYesterday = (yesterday?.wakes ?? 0) >= budget;
  const gapEnd = await loadLastGapEnd(db);

  const ages = await unackedWakeAges(db, app, resumedAt, windowSeconds, now, gapEnd, (wake) => {
    if (wake.wake.exempt || reserved.has(wake.workerId)) return { floorAt: null };
    if (!slotFree) return null;
    return { floorAt: spentYesterday ? day : null };
  });
  const active = await activeInsideWindow(db, [...ages.keys()], windowSeconds, now);
  for (const id of active) ages.delete(id);
  return ages;
}

/** Open one episode and raise its alarm, in one transaction. Null when the condition no longer holds or it is open. */
async function raise(db: PrismaClient, appId: string, hostId: string, now: Date): Promise<string | null> {
  try {
    return await db.$transaction(async (tx): Promise<string | null> => {
      // #3774's fence: uninstallApp / deleteApp hold `apps FOR UPDATE`.
      const live = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM apps WHERE id = ${appId} AND deleted_at IS NULL AND uninstalled_at IS NULL FOR SHARE`;
      if (live.length === 0) return null;
      // The lock every acknowledgement takes first: one that committed before it is seen below, one that comes later
      // waits and then finds the episode.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wakebudget:' + appId}, 0))`;
      const app = await tx.app.findUniqueOrThrow({ where: { id: appId }, select: { id: true, organizationId: true, ownerUserId: true, deliveryHostAlarmWindowSeconds: true } });
      // Judged again here, on this transaction.
      const [host] = await loadHosts(tx, appId, hostId);
      if (!host || !silentPast(host, app.deliveryHostAlarmWindowSeconds, now)) return null;
      if (await tx.hostDeliveryEpisode.findFirst({ where: { appId, hostId, endedAt: null }, select: { id: true } })) return null;
      const ages = await countedWakeAges(tx as unknown as PrismaClient, app, host.workerIds, now);
      if (ages.size === 0) return null;
      const oldest = Math.max(...ages.values());
      const wakeStart = new Date(now.getTime() - oldest * 1000);
      const episodeStart = host.lastAckedAt && host.lastAckedAt > wakeStart ? host.lastAckedAt : wakeStart;
      const windowSeconds = app.deliveryHostAlarmWindowSeconds;
      const managers = await appManagerUserIds(tx, app);
      const eventId = generateId();
      const payload: Prisma.InputJsonObject = {
        hostId,
        windowSeconds,
        windowMinutes: windowSeconds / 60,
        episodeStart: episodeStart.toISOString(),
        lastAcknowledgedAt: host.lastAckedAt ? host.lastAckedAt.toISOString() : null,
        overdueWorkerCount: ages.size,
        oldestWakeAgeSeconds: oldest,
      };
      const chain = managers.map((userId) => ({ userId, via: 'manager' }));
      await tx.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
        VALUES (${eventId}, ${appId}, ${HOST_DELIVERY_EVENT_TYPE}, NULL, NULL, 'alarm', ${JSON.stringify(chain)}::jsonb,
                ${JSON.stringify(payload)}::jsonb, ${toNaiveUtc(now)}::timestamp, NULL)`;
      // The one-open-episode-per-host index decides a race: the loser's insert fails and this transaction rolls back.
      await tx.hostDeliveryEpisode.create({ data: { appId, hostId, eventId, openedAt: now } });
      await tx.agentTeamAlarmSchedule.createMany({
        data: managers.map((_, i) => ({ eventId, chainIndex: i, dueAt: new Date(now.getTime() + i * windowSeconds * 1000), wokenAt: i === 0 ? now : null })),
      });
      // In the same transaction, so no pass sees the episode without the dark alarms it holds.
      await markHeldDarkEpisodes(tx, appId, now);
      return eventId;
      // READ COMMITTED on purpose: a snapshot taken before the lock wait would not see the acknowledgement it waited for.
    }, { timeout: 30_000, maxWait: 10_000 });
  } catch (err) {
    if (isSerializationFailure(err)) return null;
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null; // another pass opened it
    throw err;
  }
}

/**
 * One pass: end, with no recovery event, the open episodes whose App left the live set or whose host was removed or lists
 * no unretired worker; then open one for each silent host with a counted wake older than the window. Returns the ids of
 * the alarms this pass raised.
 */
export async function evaluateHostDelivery(db: PrismaClient, now = new Date()): Promise<string[]> {
  const raised: string[] = [];
  await db.$executeRaw`
    UPDATE host_delivery_episodes e SET ended_at = GREATEST(e.opened_at, ${toNaiveUtc(now)}::timestamp)
    WHERE e.ended_at IS NULL AND (
      NOT EXISTS (SELECT 1 FROM apps a WHERE a.id = e.app_id AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL)
      OR EXISTS (SELECT 1 FROM agent_team_hosts th WHERE th.app_id = e.app_id AND th.host_id = e.host_id AND th.removed_at IS NOT NULL)
      OR NOT EXISTS (
        SELECT 1 FROM host_registrations r
        JOIN host_registration_workers rw ON rw.registration_id = r.id
        JOIN workers w ON w.id = rw.worker_id AND w.app_id = r.app_id AND w.retired_at IS NULL
        WHERE r.app_id = e.app_id AND r.host_id = e.host_id))`;
  const apps = await db.app.findMany({
    where: { deletedAt: null, uninstalledAt: null, hostRegistrations: { some: {} } },
    select: { id: true, organizationId: true, ownerUserId: true, deliveryHostAlarmWindowSeconds: true },
  });
  for (const app of apps) {
    try {
      const open = new Set((await db.hostDeliveryEpisode.findMany({ where: { appId: app.id, endedAt: null }, select: { hostId: true } })).map((e) => e.hostId));
      // Only a silent host with no open episode can alarm: a healthy App derives no wakes here.
      const silent = (await loadHosts(db, app.id)).filter((h) => !open.has(h.hostId) && silentPast(h, app.deliveryHostAlarmWindowSeconds, now));
      if (silent.length === 0) continue;
      const ages = await countedWakeAges(db, app, [...new Set(silent.flatMap((h) => h.workerIds))], now);
      for (const host of silent) {
        if (!host.workerIds.some((id) => ages.has(id))) continue;
        try {
          const id = await raise(db, app.id, host.hostId, now);
          if (id) raised.push(id);
        } catch (err) {
          console.error(`[host-delivery] raising the alarm for host ${host.hostId} failed:`, err);
        }
      }
    } catch (err) {
      console.error(`[host-delivery] evaluating App ${app.id} failed:`, err);
    }
  }
  return raised;
}
