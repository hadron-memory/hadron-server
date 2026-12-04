/** #5793: resolve Agent-owned ticker names against this App only, without granting reads. */
import type { Prisma } from '../../../../generated/prisma/index.js';

type Db = Prisma.TransactionClient;
type Worker = { id: string; agentId: string; createdAt: Date };

/** `includeDisabled`: a worker may end a disabled ticker its list supplies (#5899); the wake path never passes it. */
export async function resolveRoleAgentTickers(db: Db, appId: string, workers: Worker[], opts: { includeDisabled?: boolean } = {}) {
  const agentIds = [...new Set(workers.map(w => w.agentId))];
  if (!agentIds.length) return [];
  // Workers can survive an uninstall; a subscription is effective only while their own Agent is installed.
  const installs = await db.appAgent.findMany({ where: { appId, agentId: { in: agentIds } }, select: { agentId: true, createdAt: true } });
  const installed = new Map(installs.map(i => [i.agentId, i.createdAt]));
  const agents = new Map<string, { extendsAgentId: string | null; deletedAt: Date | null }>();
  let frontier = [...installed.keys()];
  while (frontier.length) {
    const rows = await db.agent.findMany({ where: { id: { in: frontier } }, select: { id: true, extendsAgentId: true, deletedAt: true } });
    for (const a of rows) agents.set(a.id, a);
    frontier = [...new Set(rows.flatMap(a => a.extendsAgentId && !agents.has(a.extendsAgentId) ? [a.extendsAgentId] : []))];
  }
  const entries = await db.agentTickerSubscription.findMany({ where: { agentId: { in: [...agents.keys()] } }, select: { agentId: true, normalizedName: true, createdAt: true } });
  if (!entries.length) return [];
  const namesByAgent = new Map<string, Array<{ name: string; createdAt: Date }>>();
  for (const e of entries) namesByAgent.set(e.agentId, [...(namesByAgent.get(e.agentId) ?? []), { name: e.normalizedName, createdAt: e.createdAt }]);
  const tickers = await db.ticker.findMany({ where: { appId, deletedAt: null, ...(opts.includeDisabled ? {} : { enabled: true }) } });
  // Use Postgres's case folding, the same collation used when names are stored.
  const folded = await db.$queryRaw<Array<{ id: string; normalizedName: string }>>`
    SELECT id, lower(name) AS "normalizedName" FROM tickers
    WHERE app_id = ${appId} AND deleted_at IS NULL AND (${opts.includeDisabled ?? false} OR enabled = TRUE)`;
  const tickerById = new Map(tickers.map(t => [t.id, t]));
  const tickerByName = new Map(folded.flatMap(row => {
    const ticker = tickerById.get(row.id);
    return ticker ? [[row.normalizedName, ticker] as const] : [];
  }));
  const results: Array<{ workerId: string; tickerId: string; ticker: (typeof tickers)[number]; createdAt: Date }> = [];
  for (const worker of workers) {
    const installedAt = installed.get(worker.agentId);
    if (!installedAt) continue;
    const visited = new Set<string>();
    const names = new Map<string, Date>();
    let id: string | null = worker.agentId;
    while (id && !visited.has(id)) {
      visited.add(id);
      const agent = agents.get(id);
      if (!agent || agent.deletedAt) break;
      for (const entry of namesByAgent.get(id) ?? []) {
        const previous = names.get(entry.name);
        if (!previous || entry.createdAt < previous) names.set(entry.name, entry.createdAt);
      }
      id = agent.extendsAgentId;
    }
    for (const [name, declaredAt] of names) {
      const ticker = tickerByName.get(name);
      // QBV A: all three facts must have existed for the derived path to be live.
      if (ticker) results.push({ workerId: worker.id, tickerId: ticker.id, ticker, createdAt: new Date(Math.max(declaredAt.getTime(), installedAt.getTime(), worker.createdAt.getTime())) });
    }
  }
  return results;
}
