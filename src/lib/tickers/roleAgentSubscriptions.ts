/** #5793: resolve Agent-owned ticker names against this App only, without granting reads. */
import type { Prisma } from '../../generated/prisma/index.js';

type Db = Prisma.TransactionClient;
type Worker = { id: string; agentId: string };

export async function resolveRoleAgentTickers(db: Db, appId: string, workers: Worker[]) {
  const agentIds = [...new Set(workers.map(w => w.agentId))];
  if (!agentIds.length) return [];
  // Workers can survive an uninstall; a subscription is effective only while their own Agent is installed.
  const installs = await db.appAgent.findMany({ where: { appId, agentId: { in: agentIds } }, select: { agentId: true } });
  const installed = new Set(installs.map(i => i.agentId));
  const agents = new Map<string, { extendsAgentId: string | null; deletedAt: Date | null }>();
  let frontier = [...installed];
  while (frontier.length) {
    const rows = await db.agent.findMany({ where: { id: { in: frontier } }, select: { id: true, extendsAgentId: true, deletedAt: true } });
    for (const a of rows) agents.set(a.id, a);
    frontier = [...new Set(rows.flatMap(a => a.extendsAgentId && !agents.has(a.extendsAgentId) ? [a.extendsAgentId] : []))];
  }
  const entries = await db.agentTickerSubscription.findMany({ where: { agentId: { in: [...agents.keys()] } }, select: { agentId: true, normalizedName: true } });
  if (!entries.length) return [];
  const namesByAgent = new Map<string, string[]>();
  for (const e of entries) namesByAgent.set(e.agentId, [...(namesByAgent.get(e.agentId) ?? []), e.normalizedName]);
  const tickers = await db.ticker.findMany({ where: { appId, deletedAt: null, enabled: true } });
  // Use Postgres's case folding, the same collation used when names are stored.
  const folded = await db.$queryRaw<Array<{ id: string; normalizedName: string }>>`
    SELECT id, lower(name) AS "normalizedName" FROM tickers
    WHERE app_id = ${appId} AND deleted_at IS NULL AND enabled = TRUE`;
  const tickerById = new Map(tickers.map(t => [t.id, t]));
  const tickerByName = new Map(folded.flatMap(row => {
    const ticker = tickerById.get(row.id);
    return ticker ? [[row.normalizedName, ticker] as const] : [];
  }));
  const results: Array<{ workerId: string; tickerId: string; ticker: (typeof tickers)[number] }> = [];
  for (const worker of workers) {
    if (!installed.has(worker.agentId)) continue;
    const visited = new Set<string>();
    const names = new Set<string>();
    let id: string | null = worker.agentId;
    while (id && !visited.has(id)) {
      visited.add(id);
      const agent = agents.get(id);
      if (!agent || agent.deletedAt) break;
      for (const name of namesByAgent.get(id) ?? []) names.add(name);
      id = agent.extendsAgentId;
    }
    for (const name of names) {
      const ticker = tickerByName.get(name);
      if (ticker) results.push({ workerId: worker.id, tickerId: ticker.id, ticker });
    }
  }
  return results;
}
