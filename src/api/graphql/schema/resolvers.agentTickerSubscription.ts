/** #5793: Agent-owned names; App-local tickers remain the authority for wakes. */
import { Prisma } from '../../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';
import { AgentNotFoundError } from '../../../lib/entityRef/errors.js';
import { absentAsWorkerRefusal, assertNoWorkerSessionAgentManagement, type AgentManagementOp } from '../../../lib/auth/agentManagementWorkerSession.js';
import { withAuthorizedTx } from './authorizedTx.js';
import { cleanName } from './resolvers.ticker.js';
import { requireAgentAccess, resolveReadableAgentRef, type Context } from './resolvers.helpers.js';

type AgentGate = { id: string; organizationId: string | null; ownerUserId: string | null };
const absent = (e: unknown): boolean => e instanceof AgentNotFoundError;
const MAX_NAMES = 50;
const MAX_NAME_LENGTH = 64;
const limitRefusal = () => new GraphQLError('An Agent may follow at most 50 ticker names of at most 64 characters each.', { extensions: { code: 'AGENT_TICKER_SUBSCRIPTION_LIMIT' } });

// Render both user-chosen names as inert text, including in foreign App chats.
function noticeText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '')
    .replace(/@/g, '＠').replace(/\./g, '．').replace(/:/g, '：').replace(/\//g, '／')
    .replace(/\[/g, '［').replace(/\]/g, '］').replace(/\(/g, '（').replace(/\)/g, '）');
}

async function change(ctx: Context, ref: string, rawName: string, op: AgentManagementOp, add: boolean) {
  const agent: AgentGate = await absentAsWorkerRefusal(op, () => resolveReadableAgentRef(ctx, ref), absent);
  await requireAgentAccess(ctx, agent, 'ADMIN');
  const name = typeof rawName === 'string' ? rawName.trim() : '';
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
    if (name.length > MAX_NAME_LENGTH) throw limitRefusal();
    cleanName(name);
    const folded = await tx.$queryRaw<Array<{ normalizedName: string }>>`SELECT lower(${name}) AS "normalizedName"`;
    const normalizedName = folded[0]!.normalizedName;
    const existing = await tx.agentTickerSubscription.findUnique({ where: { agentId_normalizedName: { agentId: agent.id, normalizedName } } });
    if (add) {
      if (existing) return false;
      if (await tx.agentTickerSubscription.count({ where: { agentId: agent.id } }) >= MAX_NAMES) throw limitRefusal();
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
        if (!await postSystemNotice(ctx.db, appId, `Role Agent ${noticeText(agentName)} ${add ? 'added' : 'removed'} a ticker subscription: ${noticeText(name)}.`)) {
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
