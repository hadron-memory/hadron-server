/** #5793: Agent-owned names; App-local tickers remain the authority for wakes. */
import { Prisma } from '../../../../../generated/prisma/index.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { absentAsWorkerRefusal, assertNoWorkerSessionAgentManagement, refuseRefusedSessionBinding, type AgentManagementOp } from '../../../../platform/lib/auth/agentManagementWorkerSession.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { cleanName } from './resolvers.ticker.js';
import { requireAgentAccess, resolveReadableAgentRef, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

type AgentGate = { id: string; organizationId: string | null; ownerUserId: string | null };
const absent = (e: unknown): boolean => e instanceof AgentNotFoundError;

/** The most code points of an Agent name a notice shows (the ticker name's own cap, `TICKER_NAME_MAX`). */
const NOTICE_NAME_MAX = 100;
// #6205: bidi controls and default-ignorables that are never part of an emoji sequence.
const NOTICE_STRIPPED = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B\u200C\u2060\uFEFF\u00AD\u034F\u180E]/g;
// U+FE00-FE0F belongs to an emoji sequence only directly after an Extended_Pictographic character; U+200D only directly after
// or directly before one (the round-2 table of #6205). Anywhere else they are invisible text, so they are stripped.
const NOTICE_STRAY_SELECTOR = /(?<!\p{Extended_Pictographic})[\uFE00-\uFE0F]/gu;
const NOTICE_STRAY_ZWJ = /(?<!\p{Extended_Pictographic})\u200D(?!\p{Extended_Pictographic})/gu;
// #6205: markdown emphasis, code, strikethrough, inline HTML, `&` (an HTML named reference would decode to an invisible character in the portal), tables, escapes and headings, by full-width substitution like the link set.
const NOTICE_FULL_WIDTH: Record<string, string> = { '*': '＊', '_': '＿', '~': '～', '`': '｀', '<': '＜', '>': '＞', '|': '｜', '\\': '＼', '#': '＃', '&': '＆' };

/**
 * Render a user-chosen name as inert text, including in foreign App chats (#6205, cor:agt:080:25): controls, bidi controls and
 * invisible code points are stripped (first, so a stripped character cannot rebuild a neutralized one), then the link, mention
 * and markdown sets are replaced by full-width forms. `truncate` cuts an Agent name to 100 code points plus an ellipsis; the
 * ticker name is capped by `cleanName` already.
 */
export function noticeText(value: string, truncate = false): string {
  let text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '')
    .replace(NOTICE_STRIPPED, '').replace(NOTICE_STRAY_SELECTOR, '').replace(NOTICE_STRAY_ZWJ, '');
  if (truncate) {
    const points = [...text];
    // The cut can strand a ZWJ whose pictographic neighbour fell past it, so a ZWJ left at the very end of the cut text is dropped.
    if (points.length > NOTICE_NAME_MAX) text = `${points.slice(0, NOTICE_NAME_MAX).join('').replace(/\u200D$/, '')}…`;
  }
  return text
    .replace(/[*_~`<>|\\#&]/g, (c) => NOTICE_FULL_WIDTH[c]!)
    .replace(/@/g, '＠').replace(/\./g, '．').replace(/:/g, '：').replace(/\//g, '／')
    .replace(/\[/g, '［').replace(/\]/g, '］').replace(/\(/g, '（').replace(/\)/g, '）');
}

async function change(ctx: Context, ref: string, rawName: string, op: AgentManagementOp, add: boolean) {
  refuseRefusedSessionBinding(ctx, op);
  const agent: AgentGate = await absentAsWorkerRefusal(ctx, op, () => resolveReadableAgentRef(ctx, ref), absent);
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
    assertNoWorkerSessionAgentManagement(txCtx, op);
  }, async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'agent-ticker-subscriptions:' + agent.id}, 0))`;
    cleanName(name);
    const folded = await tx.$queryRaw<Array<{ normalizedName: string }>>`SELECT lower(${name}) AS "normalizedName"`;
    const normalizedName = folded[0]!.normalizedName;
    const existing = await tx.agentTickerSubscription.findUnique({ where: { agentId_normalizedName: { agentId: agent.id, normalizedName } } });
    if (add) {
      if (existing) return false;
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
    const { postSystemNotice } = await import('../../../../platform/api/graphql/schema/resolvers.teamChat.js');
    for (const { appId } of installs) {
      try {
        if (!await postSystemNotice(ctx.db, appId, `Role Agent ${noticeText(agentName, true)} ${add ? 'added' : 'removed'} a ticker subscription: ${noticeText(name)}.`)) {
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
