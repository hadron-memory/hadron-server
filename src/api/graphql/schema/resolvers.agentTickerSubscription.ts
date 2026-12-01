/** #5793: Agent-owned names; App-local tickers remain the authority for wakes. */
import { Prisma } from '../../../generated/prisma/index.js';
import { AgentNotFoundError } from '../../../lib/entityRef/errors.js';
import { absentAsWorkerRefusal, assertNoWorkerSessionAgentManagement, type AgentManagementOp } from '../../../lib/auth/agentManagementWorkerSession.js';
import { withAuthorizedTx } from './authorizedTx.js';
import { cleanName } from './resolvers.ticker.js';
import { requireAgentAccess, resolveReadableAgentRef, type Context } from './resolvers.helpers.js';
import { taskError } from './resolvers.agentTask.js';

type AgentGate = { id: string; organizationId: string | null; ownerUserId: string | null };
const absent = (e: unknown): boolean => e instanceof AgentNotFoundError;

async function change(ctx: Context, ref: string, rawName: string, op: AgentManagementOp, add: boolean) {
  const agent: AgentGate = await absentAsWorkerRefusal(op, () => resolveReadableAgentRef(ctx, ref), absent);
  await requireAgentAccess(ctx, agent, 'ADMIN');
  const name = cleanName(rawName);
  const changed = await withAuthorizedTx(ctx, [
    { kind: 'agent', id: agent.id },
    ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
    ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
  ], async txCtx => {
    const current = await txCtx.db.agent.findUnique({ where: { id: agent.id }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } });
    if (!current || current.deletedAt) throw new AgentNotFoundError(agent.id);
    if (current.organizationId !== agent.organizationId || current.ownerUserId !== agent.ownerUserId) throw new Error('Agent ownership changed; retry');
    await requireAgentAccess(txCtx, current, 'ADMIN');
    assertNoWorkerSessionAgentManagement(op);
  }, async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'agent-ticker-subscriptions:' + agent.id}, 0))`;
    const folded = await tx.$queryRaw<Array<{ normalizedName: string }>>`SELECT lower(${name}) AS "normalizedName"`;
    const normalizedName = folded[0]!.normalizedName;
    const existing = await tx.agentTickerSubscription.findUnique({ where: { agentId_normalizedName: { agentId: agent.id, normalizedName } } });
    if (add) {
      if (existing) return false;
      if (await tx.agentTickerSubscription.count({ where: { agentId: agent.id } }) >= 100) throw taskError('BAD_USER_INPUT', 'An Agent may follow at most 100 ticker names.');
      await tx.agentTickerSubscription.create({ data: { agentId: agent.id, name, normalizedName } });
      return true;
    }
    if (!existing) return false;
    await tx.agentTickerSubscription.delete({ where: { id: existing.id } });
    return true;
  });
  let announcementFailed = false;
  if (changed) {
    const agentName = (await ctx.db.agent.findUnique({ where: { id: agent.id }, select: { name: true } }))?.name ?? 'A role Agent';
    const installs = await ctx.db.appAgent.findMany({ where: { agentId: agent.id, app: { deletedAt: null, uninstalledAt: null } }, select: { appId: true } });
    const { postSystemNotice } = await import('./resolvers.teamChat.js');
    for (const { appId } of installs) {
      try {
        if (!await postSystemNotice(ctx.db, appId, `Role Agent ${agentName} ${add ? 'added' : 'removed'} a ticker subscription: ${name}.`)) {
          announcementFailed = true;
        }
      } catch { announcementFailed = true; }
    }
  }
  return { changed, announcementFailed };
}

export const agentTickerSubscriptionQueries = {
  agentTickerSubscriptions: async (_: unknown, { agentRef }: { agentRef: string }, ctx: Context) => {
    const agent = await resolveReadableAgentRef(ctx, agentRef);
    return ctx.db.agentTickerSubscription.findMany({ where: { agentId: agent.id }, orderBy: { normalizedName: 'asc' } });
  },
};
export const agentTickerSubscriptionMutations = {
  addAgentTickerSubscription: (_: unknown, { agentRef, name }: { agentRef: string; name: string }, ctx: Context) =>
    change(ctx, agentRef, name, 'addAgentTickerSubscription', true),
  removeAgentTickerSubscription: (_: unknown, { agentRef, name }: { agentRef: string; name: string }, ctx: Context) =>
    change(ctx, agentRef, name, 'removeAgentTickerSubscription', false),
};
