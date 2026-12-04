/**
 * #5704 (Holger QAI, answer A: D-2026-12-01-R4; recipient V83; climb and acknowledgement cor:agt:050:18 to :20, :24) — a
 * relaunch refusal or failure that lasts.
 *
 * A host reports each repair outcome ONCE per distinct (target, reason, failure reason) (hadron-cli `notifyResult`), so
 * the server times the condition itself, from the first report it stores. The #4247 chat notice says it once; this alarm
 * says it again, to the worker's reporting line, when it has lasted longer than the App's `relaunchAlarmMinutes`.
 *
 * EPISODES live in `relaunch_stuck_episodes` (one OPEN row per worker, a partial unique index). They are a separate record
 * from the #4247 notice's `workers.repair_notice_key`, with separate ends: a dark report with no repair outcome clears the
 * notice's marker and leaves this episode open, because the host never repeats the outcome.
 *
 * - OPEN ({@link noteRelaunchReport}, inside the host's terminal report, under the worker's row lock): a stored report whose
 *   `repair` is RELAUNCH_REFUSED, RELAUNCH_FAILED, CAP_REACHED or NO_SNAPSHOT, for a worker with an open session that is not
 *   PENDING as TEAM_PAUSED, PAUSED or STOPPED, unless the refusal's reason is PAUSED, HALTED or LEAVE_ALONE (someone chose
 *   that state). The clock is the server's store time, never the host's `checkedAt`. A later stay-down report updates the
 *   episode's latest outcome and never its clock.
 * - END in the report: a stored RELAUNCHED report, or a stored report whose status shows an agent (`AGENT_PRESENT_STATUSES`).
 * - END in the pass ({@link evaluateRelaunchStuck}): activity of the worker's open session later than the episode's start;
 *   the worker retired, without an open session, or PENDING as TEAM_PAUSED, PAUSED or STOPPED; its App deleted or
 *   uninstalled.
 * - RAISE in the pass: ONE task-less `alarm.relaunch-stuck` once the episode has been open LONGER than the App's limit, with
 *   the V83 chain (`darkAlarmChain`) and a wake schedule whose step is the limit it was raised with. The episode row is
 *   locked and its `event_id` set in the raise's transaction, so two passes or instances raise once. The raise re-reads
 *   the worker's session activity in its own snapshot (#5893), guarded against concurrent activity by the #1162 worker
 *   fence and a final NOWAIT session lock, and ends the episode instead when the worker has done work since it began.
 *
 * "Open session" means a session with no `ended_at` (and not soft-deleted), never the 24-hour liveness: a dead agent's
 * session goes quiet, and silence ends nothing (#1114).
 */

import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { loadLastEventBySession, sessionActivityAt, toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { loadPendingReasons } from '../tickers/checkPending.js';
import { AGENT_PRESENT_STATUSES } from '../workerTerminal.js';
import { RELAUNCH_STUCK_EVENT_TYPE } from '../../../proj/lib/agentTasks/events.js';
import { darkAlarmChain } from '../../../proj/lib/agentTasks/alarmChain.js';
import { EXEMPT_PENDING, partyJson } from './darkWorker.js';
import { isSerializationFailure } from '../../../../shared/lib/agentTasks/serializationFailure.js';

/** SQLSTATEs of a failure that is not about the episode row: a serialization conflict, a deadlock, a lock or statement timeout. */
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set(['40001', '40P01', '55P03', '57014']);

/**
 * A failure the caller's own retry or abort policy must see (#5933 BLIND F1): never swallowed by the episode write's savepoint.
 * Prisma's P2034 is a transaction conflict or deadlock, P2028 a transaction that expired, closed or timed out (all the
 * transaction's, never the row's); a raw statement reports the SQLSTATE under P2010.
 */
function isTransientFailure(err: unknown): boolean {
  if (isSerializationFailure(err)) return true;
  const e = err as { code?: unknown; meta?: { code?: unknown } } | null;
  return e?.code === 'P2028' || (e?.code === 'P2010' && typeof e.meta?.code === 'string' && TRANSIENT_SQLSTATES.has(e.meta.code));
}

/** #5893: the NOWAIT session lock found a row held by a writer still in flight (SQLSTATE 55P03 under P2010). */
function isLockNotAvailable(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const meta = err.meta as { code?: unknown } | undefined;
  return err.code === 'P2010' && meta?.code === '55P03';
}

type Db = PrismaClient | Prisma.TransactionClient;

export { RELAUNCH_STUCK_EVENT_TYPE };

/** The App's limit in minutes (`AgentTaskStallSchedule.relaunchAlarmMinutes`): 1 to 10080, null is the default. */
export const RELAUNCH_ALARM_DEFAULT_MINUTES = 60;
export const RELAUNCH_ALARM_MIN_MINUTES = 1;
export const RELAUNCH_ALARM_MAX_MINUTES = 10_080;

/** The repair outcomes that say the host cannot bring the worker back. */
export const STAY_DOWN_REPAIRS: ReadonlySet<string> = new Set(['RELAUNCH_REFUSED', 'RELAUNCH_FAILED', 'CAP_REACHED', 'NO_SNAPSHOT']);
/** The refusal reasons that open no episode: someone chose that state. */
export const CHOSEN_STATE_REASONS: ReadonlySet<string> = new Set(['PAUSED', 'HALTED', 'LEAVE_ALONE']);

/** The App's limit, in minutes. */
export async function relaunchAlarmMinutes(db: Db, appId: string): Promise<number> {
  const row = await db.agentTaskStallSchedule.findUnique({ where: { appId }, select: { relaunchAlarmMinutes: true } });
  return row?.relaunchAlarmMinutes ?? RELAUNCH_ALARM_DEFAULT_MINUTES;
}

/** What {@link noteRelaunchReport} needs of a stored report. */
export type StoredRelaunchReport = { status: string; repair: string | null; repairReason: string | null };

/**
 * Open, update or end the worker's episode for one report the host's terminal door has just STORED (a stale or refused
 * report never reaches here). Runs in that door's transaction, after the worker's row was locked FOR UPDATE, so two
 * reports for one worker take turns. `now` is the server's store time.
 */
export async function noteRelaunchReport(
  tx: Prisma.TransactionClient,
  args: { appId: string; workerId: string; report: StoredRelaunchReport; now: Date },
): Promise<void> {
  // #5867 (cor:agt:070:01, as Proposed): the alarm's bookkeeping is best-effort and never costs the host its report. A
  // failure in the episode write would otherwise abort the whole terminal-report transaction (every worker of the batch).
  // A savepoint confines it: the episode write is undone, the report stays stored and answered, and one line says so
  // (ids only; never the error text, which can carry row values).
  const savepoint = 'relaunch_stuck_note';
  await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
  try {
    await recordRelaunchReport(tx, args);
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (err) {
    // A serialization conflict, a deadlock or a timeout is not the episode row's fault: it propagates, so the door's own
    // retry or abort decides (the whole report is retried by the host), exactly as before the savepoint existed. The
    // savepoint is rolled back first either way, so this function leaves the transaction usable whatever its caller does
    // with the error (its one caller, the host's terminal report, lets it abort the whole transaction).
    // #6002: a rollback that itself fails means the savepoint confined nothing (the transaction is already dead), so
    // "the episode write was undone, the report stays stored" is not true. The ORIGINAL error then propagates on both paths
    // and no `note_failed` line is written (that line says the episode was undone and the report kept).
    let rolledBack = true;
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => { rolledBack = false; });
    if (!rolledBack || isTransientFailure(err)) throw err;
    const e = err as { name?: unknown; code?: unknown };
    console.warn(JSON.stringify({ event: 'relaunch_stuck.note_failed', appId: args.appId, workerId: args.workerId, error: typeof e?.name === 'string' ? e.name : null, code: e?.code ?? null }));
  }
}

async function recordRelaunchReport(
  tx: Prisma.TransactionClient,
  args: { appId: string; workerId: string; report: StoredRelaunchReport; now: Date },
): Promise<void> {
  const { appId, workerId, report, now } = args;
  const at = toNaiveUtc(now);
  if (report.repair === 'RELAUNCHED' || AGENT_PRESENT_STATUSES.has(report.status)) {
    // (a) and (b). Never before the open: the row's CHECK needs ended >= opened.
    await tx.$executeRaw`
      UPDATE relaunch_stuck_episodes SET ended_at = GREATEST(opened_at, ${at}::timestamp)
      WHERE worker_id = ${workerId} AND ended_at IS NULL`;
    return;
  }
  if (!report.repair || !STAY_DOWN_REPAIRS.has(report.repair)) return; // a dark report with no outcome changes nothing
  if (report.repairReason && CHOSEN_STATE_REASONS.has(report.repairReason)) return;
  const reason = report.repair === 'RELAUNCH_REFUSED' || report.repair === 'RELAUNCH_FAILED' ? report.repairReason : null;
  // A continuing episode takes the latest outcome; its clock never moves.
  const updated = await tx.$executeRaw`
    UPDATE relaunch_stuck_episodes SET repair = ${report.repair}, repair_reason = ${reason}
    WHERE worker_id = ${workerId} AND ended_at IS NULL`;
  if (updated > 0) return;
  if (!(await mayOpen(tx, appId, workerId, now))) return;
  // The worker's row lock makes this the only writer of its open row; ON CONFLICT is the backstop all the same.
  await tx.$executeRaw`
    INSERT INTO relaunch_stuck_episodes (id, app_id, worker_id, repair, repair_reason, opened_at)
    VALUES (${generateId()}, ${appId}, ${workerId}, ${report.repair}, ${reason}, ${at}::timestamp)
    ON CONFLICT (worker_id) WHERE ended_at IS NULL DO NOTHING`;
}

/** An episode opens only for a worker with an open session that is not PENDING for a reason someone chose. */
async function mayOpen(tx: Prisma.TransactionClient, appId: string, workerId: string, now: Date): Promise<boolean> {
  const session = await tx.session.findFirst({ where: { workerId, endedAt: null, deletedAt: null }, select: { id: true } });
  if (!session) return false;
  const pending = (await loadPendingReasons(tx, appId, [workerId], now)).get(workerId);
  return !(pending && EXEMPT_PENDING.has(pending));
}

type OpenEpisode = { id: string; appId: string; workerId: string; openedAt: Date; eventId: string | null };

/**
 * End the open episodes of one App whose condition is gone in the pass's terms: (c) activity of an open session after the
 * episode began, (d) the worker retired, without an open session, or PENDING as TEAM_PAUSED, PAUSED or STOPPED. Returns
 * the ids it ended.
 */
async function endCleared(db: PrismaClient, appId: string, open: OpenEpisode[], now: Date): Promise<Set<string>> {
  const ended = new Set<string>();
  if (open.length === 0) return ended;
  const workerIds = [...new Set(open.map((e) => e.workerId))];
  const [workers, sessions, pending] = await Promise.all([
    db.worker.findMany({ where: { id: { in: workerIds } }, select: { id: true, retiredAt: true } }),
    db.session.findMany({
      where: { workerId: { in: workerIds }, endedAt: null, deletedAt: null },
      select: { id: true, workerId: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true },
    }),
    loadPendingReasons(db, appId, workerIds, now),
  ]);
  const retired = new Set(workers.filter((w) => w.retiredAt).map((w) => w.id));
  const lastEvents = await loadLastEventBySession(db, sessions.map((s) => s.id));
  const latestActivity = new Map<string, number>();
  for (const s of sessions) {
    if (!s.workerId) continue;
    const t = sessionActivityAt(s, lastEvents.get(s.id)).getTime();
    latestActivity.set(s.workerId, Math.max(t, latestActivity.get(s.workerId) ?? -Infinity));
  }
  for (const e of open) {
    const activity = latestActivity.get(e.workerId);
    const reason = pending.get(e.workerId);
    const over =
      retired.has(e.workerId) ||
      activity === undefined || // no open session
      activity > e.openedAt.getTime() ||
      (reason != null && EXEMPT_PENDING.has(reason));
    if (!over) continue;
    // Never before the open: another instance's clock may run behind, and the row's CHECK needs ended >= opened.
    const endedAt = e.openedAt > now ? e.openedAt : now;
    const n = await db.relaunchStuckEpisode.updateMany({ where: { id: e.id, endedAt: null }, data: { endedAt } });
    if (n.count > 0) ended.add(e.id);
  }
  return ended;
}

/**
 * Raise the alarm of one episode, once: the episode row is locked and re-read, so a second pass finds `event_id` set (or
 * the episode ended) and raises nothing. Returns the alarm's id, or null.
 */
async function raise(
  db: PrismaClient,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
  episodeId: string,
  now: Date,
): Promise<string | null> {
  let chainEmpty = false;
  let workerId = '';
  try {
    const eventId = await db.$transaction(async (tx) => {
      // #3774's fence: an uninstall or delete in flight holds `apps FOR UPDATE`; after it commits nothing is raised.
      const live = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM apps WHERE id = ${app.id} AND deleted_at IS NULL AND uninstalled_at IS NULL FOR SHARE`;
      if (live.length === 0) return null;
      const [ep] = await tx.$queryRaw<{ workerId: string; repair: string; repairReason: string | null; openedAt: Date }[]>`
        SELECT worker_id AS "workerId", repair, repair_reason AS "repairReason", opened_at AS "openedAt"
        FROM relaunch_stuck_episodes
        WHERE id = ${episodeId} AND app_id = ${app.id} AND ended_at IS NULL AND event_id IS NULL
        FOR UPDATE`;
      if (!ep) return null;
      // #5867: the limit is read HERE, inside the raise's transaction (the episode row is locked; the schedule row is not, so
      // a change committing after this read is the next pass's), so a change made after the pass read it is the limit the
      // alarm is judged against, carries in its payload and steps its wake schedule with.
      const limitMinutes = await relaunchAlarmMinutes(tx, app.id);
      if (now.getTime() - ep.openedAt.getTime() <= limitMinutes * 60_000) return null;
      // #5893 (draft point 4 of the relaunch-stuck rule, cor:agt:050:12's activity): the pass's activity scan (endCleared)
      // ran outside this transaction, so activity may have committed since. Re-read the worker's open sessions and their
      // counted usage events HERE, in this SERIALIZABLE snapshot, and decide on that. Activity committed before the
      // snapshot is read and ends the episode below. Activity concurrent with the raise stops it, by one of two guards:
      // - a NEW row (a session of the worker, a usage event naming one) upserts the worker's #1162 fence tuple
      //   (prisma/worker-reference-invariants.sql), and so does this raise's alarm insert (`subject_worker_id`): committed
      //   after the snapshot, the insert fails with 40001; still in flight, it waits and then fails the same way;
      // - an UPDATE of a session row that changes no reference (the heartbeat, `touchLiveSession`) takes no fence, so the
      //   raise's LAST statement locks the sessions it judged FOR SHARE NOWAIT (see there).
      // Either failure raises nothing, and the next pass decides on the committed activity. Activity that starts after
      // both guards passed waits for this commit, so it is after the raise, which keeps the alarm (cor:agt:050:20).
      const sessions = await tx.$queryRaw<{ id: string; startedAt: Date; updatedAt: Date | null; autoExpiredAt: Date | null; endedAt: Date | null }[]>`
        SELECT id, started_at AS "startedAt", updated_at AS "updatedAt", auto_expired_at AS "autoExpiredAt", ended_at AS "endedAt"
        FROM sessions
        WHERE worker_id = ${ep.workerId} AND ended_at IS NULL AND deleted_at IS NULL`;
      const lastEvents = await loadLastEventBySession(tx, sessions.map((s) => s.id));
      const recovered = sessions.some((s) => sessionActivityAt(s, lastEvents.get(s.id)).getTime() > ep.openedAt.getTime());
      if (recovered) {
        // Ended here, so no later pass can raise for a period the worker's own activity has already ended.
        await tx.$executeRaw`
          UPDATE relaunch_stuck_episodes SET ended_at = GREATEST(opened_at, ${toNaiveUtc(now)}::timestamp)
          WHERE id = ${episodeId} AND ended_at IS NULL`;
        return null;
      }
      workerId = ep.workerId;
      const chain = await darkAlarmChain(tx, app, ep.workerId);
      chainEmpty = chain.length === 0;
      const eventId = generateId();
      // Closed codes only, never a host string (cor:agt:070:01). `repair` and `repairReason` are evidence (EVIDENCE_KEYS).
      const payload: Prisma.InputJsonObject = { repair: ep.repair, repairReason: ep.repairReason, limitMinutes };
      await tx.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
        VALUES (${eventId}, ${app.id}, ${RELAUNCH_STUCK_EVENT_TYPE}, NULL, ${ep.workerId}, 'alarm', ${JSON.stringify(chain.map(partyJson))}::jsonb,
                ${JSON.stringify(payload)}::jsonb, ${toNaiveUtc(now)}::timestamp, NULL)`;
      await tx.relaunchStuckEpisode.update({ where: { id: episodeId }, data: { eventId } });
      // cor:agt:050:19 — the nearest owner is woken now; owner i falls due i limits later, unless acknowledged first. The
      // schedule is written now, so a raised alarm keeps the interval it was raised with.
      const stepMs = limitMinutes * 60_000;
      await tx.agentTeamAlarmSchedule.createMany({
        data: chain.map((_, i) => ({ eventId, chainIndex: i, dueAt: new Date(now.getTime() + i * stepMs), wokenAt: i === 0 ? now : null })),
      });
      // #5893, the heartbeat guard. Under SERIALIZABLE, locking a row updated after the snapshot fails with 40001, and
      // NOWAIT fails a row a writer still holds with 55P03. It is the LAST statement on purpose: holding it, the raise
      // never waits on anything else, so it closes no lock cycle with a writer that holds the fence or the worker row and
      // then writes a session row (#6036 BLIND). A writer that locks a session row after this waits for the commit.
      if (sessions.length > 0) {
        await tx.$queryRaw`SELECT id FROM sessions WHERE id = ANY(${sessions.map((s) => s.id)}::text[]) ORDER BY id FOR SHARE NOWAIT`;
      }
      return eventId;
      // SERIALIZABLE like the other alarms: the chain names manager users, sealed, and `mergeUsers` refuses to merge an
      // account named in an open alarm.
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    // #2807's line: nobody to wake. Ids only, once per raised episode, after the commit.
    if (eventId && chainEmpty) console.warn(JSON.stringify({ event: 'relaunch_stuck.chain_empty', appId: app.id, workerId, eventId }));
    return eventId;
  } catch (err) {
    // A concurrent pass, or (#5893) worker activity that committed after this snapshot (40001) or whose session write is
    // still in flight (55P03, the NOWAIT heartbeat guard): the next pass decides again.
    if (isSerializationFailure(err) || isLockNotAvailable(err)) return null;
    throw err;
  }
}

/**
 * One pass: end the episodes of dead Apps, end the episodes whose condition is gone, then raise one alarm for each
 * episode open longer than its App's limit. Returns the ids of the alarms raised.
 */
export async function evaluateRelaunchStuck(db: PrismaClient, now = new Date()): Promise<string[]> {
  // (d) the App deleted or uninstalled: later passes skip a dead App, so its episodes are ended here, once.
  await db.$executeRaw`
    UPDATE relaunch_stuck_episodes e SET ended_at = GREATEST(e.opened_at, ${toNaiveUtc(now)}::timestamp)
    FROM apps a
    WHERE a.id = e.app_id AND e.ended_at IS NULL AND (a.deleted_at IS NOT NULL OR a.uninstalled_at IS NOT NULL)`;
  const raised: string[] = [];
  const open = await db.relaunchStuckEpisode.findMany({
    where: { endedAt: null, app: { deletedAt: null, uninstalledAt: null } },
    select: { id: true, appId: true, workerId: true, openedAt: true, eventId: true },
    orderBy: { openedAt: 'asc' },
  });
  const byApp = new Map<string, OpenEpisode[]>();
  for (const e of open) {
    const list = byApp.get(e.appId);
    if (list) list.push(e);
    else byApp.set(e.appId, [e]);
  }
  for (const [appId, episodes] of byApp) {
    // One App's failure must not stop the others.
    try {
      const ended = await endCleared(db, appId, episodes, now);
      const due = episodes.filter((e) => !ended.has(e.id) && e.eventId === null);
      if (due.length === 0) continue;
      const app = await db.app.findUnique({ where: { id: appId }, select: { id: true, organizationId: true, ownerUserId: true } });
      if (!app) continue;
      // Read per pass, so a changed limit applies to every episode not yet raised.
      const limitMinutes = await relaunchAlarmMinutes(db, appId);
      for (const e of due) {
        if (now.getTime() - e.openedAt.getTime() <= limitMinutes * 60_000) continue;
        try {
          const id = await raise(db, app, e.id, now);
          if (id) raised.push(id);
        } catch (err) {
          console.error(`[relaunch-stuck] raising the alarm for episode ${e.id} failed:`, err);
        }
      }
    } catch (err) {
      console.error(`[relaunch-stuck] evaluating App ${appId} failed:`, err);
    }
  }
  return raised;
}
