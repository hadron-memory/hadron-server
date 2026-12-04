/**
 * #5915 (Holger, 2026-12-02: "If a worker is suspected to be unavailable: push a message into the chat and if the chat
 * responds, the worker is available ... even if we use an LLM, that would still be acceptable. It would then be an
 * optional feature"; cor:agt:060:11, Proposed) — the optional liveness probe.
 *
 * Off unless the App turns it on: the App's `properties` carry `stallProbe: true` (written, like every property, by whoever
 * manages the App; the platform reads only this one key and only for this). When it is on, a worker the stall rules have
 * marked unavailable (`stalled`, set by `stall-rule`) gets ONE probe in the App's team chat per quiet period: a platform-
 * authored line mentioning that worker alone. A RESPONSE is any Hadron call by the worker (it reads the probe, or posts, or
 * calls a tool): that is activity already (cor:agt:050:12), and `clearStalledMarks` clears the mark at its next pass
 * (cor:agt:060:11), so no new liveness rule is needed and the host-only variant (a turn the host saw, with no Hadron call;
 * QBY) is NOT built.
 *
 * - ONE PROBE PER STALL EPISODE: a probe exists when a platform-authored line of exactly this text (it names the worker and its slug)
 *   was posted after the worker's last activity. The check and the post share one transaction under an advisory lock on the
 *   worker, so two passes or two instances post once. A worker that answers is active after the probe, so its next stall is
 *   a new episode and gets a new probe; a worker that stays quiet is never probed twice.
 * - NEVER A DRIVEN WORKER: a worker with activity inside the App's no-progress window is not probed.
 * - ISOLATION: the probe goes only to its own App's team chat, mentions only that worker, and reads only that App's rows.
 *   It writes nothing to the availability record: it never clears or sets a mark.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { mentionTokenOf } from '../../../platform/lib/mentionToken.js';
import { lockWorkerNames } from '../../../platform/lib/workerName.js';
import { effectiveWindows } from './stall.js';
import { loadWorkersActivity } from '../../../platform/api/graphql/schema/resolvers.worker.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';

/** The App `properties` key that turns the probe on (exactly `true`). */
export const STALL_PROBE_PROPERTY = 'stallProbe';

/** A name is tenant-set and reaches a platform-authored line: markdown-significant characters are dropped. */
const plainName = (s: string): string => s.replace(/[\[\]()<>`*_~|\\@]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * The line posted: fixed text around the worker's own name and its slug (the dedupe key is this exact text). The name is
 * not unique in an App (the slug is, `workers_app_slug_uniq`), so the slug keeps two same-named workers, or names that
 * collide after `plainName`, from suppressing each other's probe.
 */
export function probeBody(workerName: string, workerSlug: string): string {
  return `${plainName(workerName)} (worker ${workerSlug}) was marked stalled by the stall rules. This is a liveness probe: if you are working, any Hadron call of yours (reading this message, or posting) clears the mark.`;
}

/** True when another live worker of the App maps to the same mention token (read on the caller's transaction). */
async function tokenIsShared(tx: Prisma.TransactionClient, appId: string, workerId: string, token: string): Promise<boolean> {
  const others = await tx.worker.findMany({ where: { appId, retiredAt: null, id: { not: workerId } }, select: { name: true } });
  return others.some((o) => mentionTokenOf(o.name) === token);
}

/**
 * An episode is forgotten when its mark is gone or replaced, judged on the database and not on what this pass happened to read: a
 * failed page, or a worker briefly active inside the window, must not make an unchanged episode warn again.
 */
async function forgetEndedEpisodes(db: PrismaClient): Promise<void> {
  if (warnedEpisodes.size === 0) return;
  try {
    // Only the keys held NOW are candidates: a warning an overlapping pass adds while this read runs is never judged here.
    const snapshot = [...warnedEpisodes];
    const ids = [...new Set(snapshot.map((k) => k.split(':')[0]))];
    const marks = await db.workerAvailability.findMany({
      where: { workerId: { in: ids }, state: 'unavailable', reason: 'stalled', setBy: 'stall-rule' },
      select: { workerId: true, setAt: true },
    });
    const live = new Set(marks.map((m) => `${m.workerId}:${m.setAt.getTime()}:`));
    for (const k of snapshot) if (!live.has(k.slice(0, k.lastIndexOf(':') + 1))) warnedEpisodes.delete(k);
  } catch {
    // keep everything: a failed read must not repeat a warning
  }
}

/** Stalled records per page. Mutable only so a test can exercise a page boundary with a few workers (like `CHAT_FILTER_SCAN`). */
export const STALL_PROBE_PAGE = { size: 200 };

/**
 * Warnings already logged for a stall episode (#5998 item 3): `<worker>:<mark time>:<kind>`. An episode is one mark by the stall
 * rule, so a worker that stays unaddressable logs once per episode, not once per tick. Held per process; a restart logs once more.
 */
const warnedEpisodes = new Set<string>();

function warnOncePerEpisode(workerId: string, setAt: Date, kind: string, message: string): void {
  const key = `${workerId}:${setAt.getTime()}:${kind}`;
  if (warnedEpisodes.has(key)) return;
  warnedEpisodes.add(key);
  console.warn(message);
}

/** Post the probe for each stalled worker of an App with the setting on that has none outstanding. Returns how many were posted. */
export async function probeStalledWorkers(db: PrismaClient, now: Date): Promise<number> {
  // Dynamic on purpose: resolvers.teamChat.js imports the stall evaluator's module graph, so a static import here would be a cycle.
  const { postSystemNotice } = await import('../../../platform/api/graphql/schema/resolvers.teamChat.js');
  let posted = 0;
  let after: string | null = null;
  for (;;) {
    const page: { workerId: string; setAt: Date; worker: { id: string; name: string; slug: string; appId: string } }[] = await db.workerAvailability.findMany({
      where: {
        state: 'unavailable', reason: 'stalled', setBy: 'stall-rule',
        ...(after ? { workerId: { gt: after } } : {}),
        worker: { retiredAt: null, app: { deletedAt: null, uninstalledAt: null, properties: { path: [STALL_PROBE_PROPERTY], equals: true } } },
      },
      select: { workerId: true, setAt: true, worker: { select: { id: true, name: true, slug: true, appId: true } } },
      orderBy: { workerId: 'asc' },
      take: STALL_PROBE_PAGE.size,
    });
    if (page.length === 0) break;
    after = page[page.length - 1].workerId;
    // A read that fails loses this page only (#5998 item 1): the cursor has moved, so the next page, and every other App on it, still runs.
    let activity: Awaited<ReturnType<typeof loadWorkersActivity>>;
    let windows: Map<string, ReturnType<typeof effectiveWindows>>;
    let rosters: Map<string, Map<string, number>>; // appId -> mention token -> live workers holding it
    try {
      activity = await loadWorkersActivity({ db } as unknown as Context, page.map((r) => r.workerId), now);
      const appIds = [...new Set(page.map((r) => r.worker.appId))];
      windows = new Map((await db.agentTaskStallSchedule.findMany({ where: { appId: { in: appIds } } })).map((r) => [r.appId, effectiveWindows(r)]));
      // The roster once per page (#5998 item 2): a worker whose token is plainly shared is skipped here, with no lock and no
      // transaction. The claim re-reads it under the name lock, but only for a worker that is about to be posted.
      rosters = new Map();
      for (const w of await db.worker.findMany({ where: { appId: { in: appIds }, retiredAt: null }, select: { appId: true, name: true } })) {
        const t = mentionTokenOf(w.name);
        if (!t) continue;
        const byToken = rosters.get(w.appId) ?? new Map<string, number>();
        byToken.set(t, (byToken.get(t) ?? 0) + 1);
        rosters.set(w.appId, byToken);
      }
    } catch (err) {
      console.error('[stall-probe] reading a page failed; its workers are skipped this pass:', err);
      if (page.length < STALL_PROBE_PAGE.size) break;
      continue;
    }
    for (const r of page) {
      const lastActiveAt = activity.get(r.workerId)?.lastActiveAt ?? null;
      const windowMs = (windows.get(r.worker.appId) ?? effectiveWindows(null)).noProgressMinutes * 60_000;
      if (lastActiveAt && now.getTime() - lastActiveAt.getTime() < windowMs) continue; // driven inside the window
      try {
        const body = probeBody(r.worker.name, r.worker.slug);
        const token = mentionTokenOf(r.worker.name);
        // The mention filter matches every worker whose name maps to a token, and the map is lossy: a name with no token
        // cannot be addressed. A token shared with another live worker is judged in the claim, under the App's worker-name
        // lock (the one a cast takes), so a worker cast meanwhile cannot slip in between the check and the post.
        if (!token) {
          warnOncePerEpisode(r.workerId, r.setAt, 'no-token', `[stall-probe] worker ${r.workerId} has no mention token; not probed`);
          continue;
        }
        if ((rosters.get(r.worker.appId)?.get(token) ?? 0) > 1) {
          warnOncePerEpisode(r.workerId, r.setAt, 'shared-token', `[stall-probe] worker ${r.workerId} shares its mention token with another worker; not probed`);
          continue;
        }
        const ok = await postSystemNotice(
          db, r.worker.appId, body,
          async (tx: Prisma.TransactionClient) => {
            // Defense in depth: the claim already runs under the chat's append lock, which serializes concurrent passes per chat.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stall-probe:${r.workerId}`}))`;
            // Still marked, by the stall rule: a mark that cleared or changed since the read is no reason to probe.
            const [still] = await tx.$queryRaw<{ workerId: string }[]>`
              SELECT worker_id AS "workerId" FROM worker_availability
              WHERE worker_id = ${r.workerId} AND state = 'unavailable' AND reason = 'stalled' AND set_by = 'stall-rule'`;
            if (!still) return false;
            // One outstanding probe per quiet period: a probe line newer than the worker's last activity.
            const outstanding = await tx.node.findFirst({
              where: {
                // Platform-authored only: a person can post the same public text, and must not suppress the probe.
                nodeType: 'chat-message', content: body, deletedAt: null, memory: { appId: r.worker.appId },
                data: { path: ['authorSystem'], equals: true },
                ...(lastActiveAt ? { createdAt: { gt: lastActiveAt } } : {}),
              },
              select: { id: true },
            });
            if (outstanding) return false; // the steady state of a quiet worker: no roster read, no name lock
            // Serialize with a cast (cor:agt:020:02 naming): the roster read below sees every committed cast, and a later one waits.
            await lockWorkerNames(tx, r.worker.appId);
            if (await tokenIsShared(tx, r.worker.appId, r.workerId, token)) {
              warnOncePerEpisode(r.workerId, r.setAt, 'shared-token', `[stall-probe] worker ${r.workerId} shares its mention token with another worker; not probed`);
              return false;
            }
            return true;
          },
          [token],
        );
        if (ok) posted += 1;
      } catch (err) {
        console.error(`[stall-probe] posting for worker ${r.workerId} failed:`, err);
      }
    }
    if (page.length < STALL_PROBE_PAGE.size) break;
  }
  await forgetEndedEpisodes(db);
  return posted;
}
