/** #2677: one routed pick over #2608's candidates; a read only, never assignment or delivery. */
import { Prisma } from '../../../../../generated/prisma/index.js';
import { type Context, requireReadableAgent, withoutRequestCaches } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { loadRoleCandidates } from './resolvers.registerRoleCandidates.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { appManagerUserIds, managesApp } from '../../../../platform/lib/auth/appManagement.js';
import { resolveRoleAgentTickers } from '../../../lib/tickers/roleAgentSubscriptions.js';
import { SUBSCRIBABLE_ALARM_TYPES, ALARM_REASON_PREFIX } from '../../../lib/tickers/alarmReasons.js';
import { compareRank, loadWorkerWorkStates, matchable } from '../../../../proj/lib/agentTasks/matcher.js';

type Entry = { kind: 'WORKER' | 'USER'; id: string };

async function agentReadable(tx: Prisma.TransactionClient, c: Context, agentId: string): Promise<boolean> {
  const agent = await tx.agent.findUnique({ where: { id: agentId } });
  try { await requireReadableAgent(c, agent, agentId); return true; }
  catch (e) { if (e instanceof AgentNotFoundError) return false; throw e; }
}

const CLOSED_REASONS = ['read-team-channel', 'every-tick', 'live-check'];

/** Whether a ticker's stored reason names this code: the code itself, or its alarm spelling (a retired alarm kind never matches). */
function reasonNamesCode(reason: string, code: string): boolean {
  if (CLOSED_REASONS.includes(reason)) return false;
  if (reason === `${ALARM_REASON_PREFIX}${code}`) return SUBSCRIBABLE_ALARM_TYPES.includes(code);
  return reason === code;
}

/** The workers (ids) whose Agent chain selects, by name, a live ticker of this App that carries `code` (#5793's resolution). */
async function subscribedWorkerIds(
  tx: Prisma.TransactionClient, appId: string, states: Array<{ id: string }>, agentOf: Map<string, string>, code: string,
): Promise<string[]> {
  // createdAt is not on the matcher's state; the subscription's effective time needs it (#5793).
  const rows = await tx.worker.findMany({ where: { id: { in: states.map((w) => w.id) }, appId }, select: { id: true, createdAt: true } });
  const workers = rows.flatMap((w) => { const agentId = agentOf.get(w.id); return agentId ? [{ id: w.id, agentId, createdAt: w.createdAt }] : []; });
  const subs = await resolveRoleAgentTickers(tx, appId, workers);
  return [...new Set(subs.filter((s) => s.ticker.reasons.some((r) => reasonNamesCode(r, code))).map((s) => s.workerId))];
}

export const registerRolePickQueries = {
  registerRolePick: async (_: unknown, args: { appRef: string; code: string; workerRef?: string | null }, ctx: Context) =>
    ctx.db.$transaction(async (tx) => {
      const c = withoutRequestCaches(ctx, tx);
      const { appId, app, candidates, agentOf } = await loadRoleCandidates(tx, c, args.appRef, args.code, { bySession: true });
      const result = (entries: Entry[]) => ({ appId, code: args.code, entries });
      // Eligibility is the matcher's own predicate (cor:agt:060:05), role from the open session's placement (#2458).
      const states = (await loadWorkerWorkStates(tx as never, appId, new Date(), { bySession: true })).filter((w) => w.free && matchable(w));
      const eligible = new Map(states.map((w) => [w.id, w]));
      const pickOne = (ids: string[]): Entry[] => {
        const best = ids.map((id) => eligible.get(id)).filter((w): w is NonNullable<typeof w> => !!w).sort(compareRank)[0];
        return best ? [{ kind: 'WORKER', id: best.id }] : [];
      };

      // 1. A named worker wins only as a candidate for this code (the task in its chain; readable and
      //    not retired by #2608's gate) AND free (cor:agt:110:05); otherwise it reads as naming nobody.
      if (args.workerRef && candidates.some((x) => x.worker.id === args.workerRef)) {
        const hit = pickOne([args.workerRef]);
        if (hit.length) return result(hit);
      }
      // 2. The role holders: lowest depth with an eligible worker, then the next depth.
      for (const depth of [...new Set(candidates.map((x) => x.depth))].sort((a, b) => a - b)) {
        const hit = pickOne(candidates.filter((x) => x.depth === depth).map((x) => x.worker.id));
        if (hit.length) return result(hit);
      }
      // 3. One worker whose role Agent subscribes to this code (cor:agt:110:05 step 3, #5776): a ticker of this App
      //    carries the code as a reason and the worker's Agent chain selects that ticker by name (#5793). No role is
      //    searched by its name and the reporting line is never used. Eligibility is the matcher's (above); the Agent
      //    must be readable to the caller, so a subscription never grants a read and never perturbs the pick.
      //    Deliberate (Holger, 2026-11-22, ruling 0270; Decided in cor:agt:110:05): the literal `coordinator`
      //    fallback is gone. Until a role Agent selects a ticker carrying the code, a code with no step 1 or 2
      //    candidate falls to the App's managers (step 4). Not a regression; there is no migration and no flag.
      const subscribers = await subscribedWorkerIds(tx, appId, states, agentOf, args.code);
      const readable: string[] = [];
      for (const id of subscribers) {
        const agentId = agentOf.get(id);
        if (agentId && await agentReadable(tx, c, agentId)) readable.push(id);
      }
      const subscriber = pickOne(readable);
      if (subscriber.length) return result(subscriber);
      // 4. The App's managers, users, in the helper's order; only a manager caller sees them.
      if (await managesApp({ ...c, db: tx } as never, app as never)) {
        return result((await appManagerUserIds(tx, app as never)).map((id) => ({ kind: 'USER' as const, id })));
      }
      return result([]);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 }),
};
