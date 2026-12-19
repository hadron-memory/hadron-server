/**
 * #6293: the row reads behind the `Agent`, `App` and `Organization` field resolvers, one statement per tick instead of
 * one per parent. Each returns the ROWS the per-parent read returned, in its order, and decides NOTHING about who may
 * see them: every read gate stays in the field resolver and runs per caller on each row (cor:acl:110:02). Keyed by the
 * request context (`tickBatch`), and no result is kept past the tick.
 */
import { DEFAULT_AI_CONFIG_NAME } from '../../../../modules/platform/lib/aiConfig.js';
import { AGENT_INCLUDE, type Context } from '../../../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { defaultAiConfigMemo } from '../../../../modules/platform/api/graphql/schema/resolvers.helpers.aiConfig.js';
import { loadApp } from '../../../../modules/platform/api/graphql/schema/resolvers.helpers.app.js';
import { countUsableAppInstallations } from '../../../../modules/platform/lib/appAgent.js';
import { listAppInstallations } from '../../../../modules/platform/lib/appInstallations.js';
import { tickBatch } from '../../../../modules/core/api/graphql/schema/tickBatch.js';
import type { Prisma } from '../../../../generated/prisma/index.js';

const groupBy = <Row>(rows: readonly Row[], keyOf: (row: Row) => string | null): Map<string, Row[]> => {
  const found = new Map<string, Row[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const list = found.get(key);
    if (list) list.push(row); else found.set(key, [row]);
  }
  return found;
};
const byId = <Row extends { id: string }>(rows: readonly Row[]) => new Map(rows.map((row) => [row.id, row]));

export const organizationRowOf = tickBatch<string, Prisma.OrganizationGetPayload<object> | null>(
  async (ctx, ids) => byId(await ctx.db.organization.findMany({ where: { id: { in: ids } } })), null);

export const agentRowOf = tickBatch<string, Prisma.AgentGetPayload<object> | null>(
  async (ctx, ids) => byId(await ctx.db.agent.findMany({ where: { id: { in: ids } } })), null);

export const agentWithItemsOf = tickBatch<string, Prisma.AgentGetPayload<{ include: typeof AGENT_INCLUDE }> | null>(
  async (ctx, ids) => byId(await ctx.db.agent.findMany({ where: { id: { in: ids } }, include: AGENT_INCLUDE })), null);

export const agentImportsOf = tickBatch<string, Prisma.AgentImportGetPayload<object>[]>(
  async (ctx, parentIds) => groupBy(
    await ctx.db.agentImport.findMany({ where: { parentAgentId: { in: parentIds } }, orderBy: { position: 'asc' } }),
    (row) => row.parentAgentId,
  ), []);

export const appInstallationsOf = tickBatch<string, Awaited<ReturnType<typeof listAppInstallations>>>(
  async (ctx, appIds) => groupBy(await listAppInstallations(ctx.db, appIds), (row) => row.appId), []);

export const appCountOf = tickBatch<string, number>(
  (ctx, agentIds) => countUsableAppInstallations(ctx.db, agentIds), 0);

export const appMemberCountOf = tickBatch<string, number>(async (ctx, appIds) => new Map(
  (await ctx.db.appMember.groupBy({ by: ['appId'], where: { appId: { in: appIds } }, _count: { _all: true } }))
    .map((row) => [row.appId, row._count._all]),
), 0);

const appRowOf = tickBatch<string, Prisma.AppGetPayload<object> | null>(
  async (ctx, ids) => byId(await ctx.db.app.findMany({ where: { id: { in: ids } } })), null);

/** Fill `loadApp`'s own request memo for this App from a batched read, so the gates that call it find the row there. */
export function primeAppRow(ctx: Context, appId: string): ReturnType<typeof loadApp> {
  const cache = (ctx.appRowCache ??= new Map());
  if (!cache.has(appId)) cache.set(appId, appRowOf(ctx, appId));
  return loadApp(ctx, appId);
}

const aiConfigRows = (ownerFk: 'agentId' | 'appId') => tickBatch<string, Prisma.AiServiceConfigGetPayload<object> | null>(
  async (ctx, ownerIds) => new Map((await ctx.db.aiServiceConfig.findMany({
    where: { [ownerFk]: { in: ownerIds }, name: DEFAULT_AI_CONFIG_NAME },
  })).map((row) => [row[ownerFk]!, row])), null);
const aiConfigByAgent = aiConfigRows('agentId');

/** Fill `defaultAiConfigOf`'s memo for this Agent parent from a batched read ((agent_id, name) is unique). */
export function primeAgentAiConfig(ctx: Context, agent: { id: string }): void {
  if (!defaultAiConfigMemo.has(agent)) defaultAiConfigMemo.set(agent, aiConfigByAgent(ctx, agent.id));
}
