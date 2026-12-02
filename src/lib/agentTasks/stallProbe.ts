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
 * - ONE PROBE PER STALL EPISODE: a probe exists when a platform-authored line of exactly this text (it names the worker)
 *   was posted after the worker's last activity. The check and the post share one transaction under an advisory lock on the
 *   worker, so two passes or two instances post once. A worker that answers is active after the probe, so its next stall is
 *   a new episode and gets a new probe; a worker that stays quiet is never probed twice.
 * - NEVER A DRIVEN WORKER: a worker with activity inside the App's no-progress window is not probed.
 * - ISOLATION: the probe goes only to its own App's team chat, mentions only that worker, and reads only that App's rows.
 *   It writes nothing to the availability record: it never clears or sets a mark.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { mentionTokenOf } from '../mentionToken.js';
import { effectiveWindows } from './stall.js';
import { loadWorkersActivity } from '../../api/graphql/schema/resolvers.worker.js';
import type { Context } from '../../api/graphql/schema/resolvers.helpers.js';

/** The App `properties` key that turns the probe on (exactly `true`). */
export const STALL_PROBE_PROPERTY = 'stallProbe';

/** A name is tenant-set and reaches a platform-authored line: markdown-significant characters are dropped. */
const plainName = (s: string): string => s.replace(/[\[\]()<>`*_~|\\@]/g, ' ').replace(/\s+/g, ' ').trim();

/** The line posted: fixed text around the worker's own name (the dedupe key is this exact text). */
export function probeBody(workerName: string): string {
  return `${plainName(workerName)} was marked stalled by the stall rules. This is a liveness probe: if you are working, any Hadron call of yours (reading this message, or posting) clears the mark.`;
}

/** Stalled records per page. */
const PROBE_PAGE = 200;

/** Post the probe for each stalled worker of an App with the setting on that has none outstanding. Returns how many were posted. */
export async function probeStalledWorkers(db: PrismaClient, now: Date): Promise<number> {
  const { postSystemNotice } = await import('../../api/graphql/schema/resolvers.teamChat.js');
  let posted = 0;
  let after: string | null = null;
  for (;;) {
    const page: { workerId: string; worker: { id: string; name: string; appId: string } }[] = await db.workerAvailability.findMany({
      where: {
        state: 'unavailable', reason: 'stalled', setBy: 'stall-rule',
        ...(after ? { workerId: { gt: after } } : {}),
        worker: { retiredAt: null, app: { deletedAt: null, uninstalledAt: null, properties: { path: [STALL_PROBE_PROPERTY], equals: true } } },
      },
      select: { workerId: true, worker: { select: { id: true, name: true, appId: true } } },
      orderBy: { workerId: 'asc' },
      take: PROBE_PAGE,
    });
    if (page.length === 0) break;
    after = page[page.length - 1].workerId;
    const activity = await loadWorkersActivity({ db } as unknown as Context, page.map((r) => r.workerId), now);
    const appIds = [...new Set(page.map((r) => r.worker.appId))];
    const windows = new Map((await db.agentTaskStallSchedule.findMany({ where: { appId: { in: appIds } } })).map((r) => [r.appId, effectiveWindows(r)]));
    for (const r of page) {
      const lastActiveAt = activity.get(r.workerId)?.lastActiveAt ?? null;
      const windowMs = (windows.get(r.worker.appId) ?? effectiveWindows(null)).noProgressMinutes * 60_000;
      if (lastActiveAt && now.getTime() - lastActiveAt.getTime() < windowMs) continue; // driven inside the window
      try {
        const body = probeBody(r.worker.name);
        const token = mentionTokenOf(r.worker.name);
        const ok = await postSystemNotice(
          db, r.worker.appId, body,
          async (tx: Prisma.TransactionClient) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`stall-probe:${r.workerId}`}))`;
            // Still marked, by the stall rule: a mark that cleared or changed since the read is no reason to probe.
            const [still] = await tx.$queryRaw<{ workerId: string }[]>`
              SELECT worker_id AS "workerId" FROM worker_availability
              WHERE worker_id = ${r.workerId} AND state = 'unavailable' AND reason = 'stalled' AND set_by = 'stall-rule'`;
            if (!still) return false;
            // One outstanding probe per quiet period: a probe line newer than the worker's last activity.
            const outstanding = await tx.node.findFirst({
              where: {
                nodeType: 'chat-message', content: body, deletedAt: null, memory: { appId: r.worker.appId },
                ...(lastActiveAt ? { createdAt: { gt: lastActiveAt } } : {}),
              },
              select: { id: true },
            });
            return !outstanding;
          },
          token ? [token] : [],
        );
        if (ok) posted += 1;
      } catch (err) {
        console.error(`[stall-probe] posting for worker ${r.workerId} failed:`, err);
      }
    }
    if (page.length < PROBE_PAGE) break;
  }
  return posted;
}
