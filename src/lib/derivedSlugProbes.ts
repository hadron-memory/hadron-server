// #5300 item 2: the derived doors' probes, one indexed query per batch of exact candidates (see derivedSlug.ts,
// DERIVED_SLUG_PROBE_BATCH). Each counts every row that holds a candidate, live or soft-deleted, so a derived slug
// never takes a deleted holder's address (the #5203 gate's choice for these doors, section 3; createMemoryInApp
// personal/private follows hrn:node:hadronmemory.com:specs:cor:dmo:060:20 R6 instead and does not come through here).

import type { Prisma } from '../generated/prisma/index.js';
import type { TakenAmong } from './derivedSlug.js';

type ProbeDb = Pick<Prisma.TransactionClient, 'memory' | 'agent' | 'app'>;

/** The candidates whose `<root>:<candidate><suffix>` some memory holds as its `urn` or its `legacyUrn`. */
export function memoryTakenAmong(db: Pick<ProbeDb, 'memory'>, root: string, suffix = ''): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}${suffix}`, c]));
    const urns = [...byUrn.keys()];
    const rows = await db.memory.findMany({
      where: { OR: [{ urn: { in: urns } }, { legacyUrn: { in: urns } }] },
      select: { urn: true, legacyUrn: true },
    });
    const taken: string[] = [];
    for (const r of rows) {
      for (const urn of [r.urn, r.legacyUrn]) {
        const c = urn ? byUrn.get(urn) : undefined;
        if (c !== undefined) taken.push(c);
      }
    }
    return taken;
  };
}

/**
 * The candidates whose `<root>:<candidate>` an Agent holds, and, when the door provisions the system memory, whose
 * `<root>:<candidate>-system` a memory holds. Two queries per batch, one per table.
 */
export function agentTakenAmong(db: Pick<ProbeDb, 'agent' | 'memory'>, root: string, opts: { systemMemory: boolean }): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}`, c]));
    const rows = await db.agent.findMany({ where: { urn: { in: [...byUrn.keys()] } }, select: { urn: true } });
    const taken = rows.map((r) => byUrn.get(r.urn)).filter((c): c is string => c !== undefined);
    if (opts.systemMemory) taken.push(...await memoryTakenAmong(db, root, '-system')(candidates));
    return taken;
  };
}

/** The candidates whose `<root>:<candidate>` an App holds on the active index (`uninstalled_at IS NULL`, apps_urn_active_uniq). */
export function appTakenAmong(db: Pick<ProbeDb, 'app'>, root: string): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}`, c]));
    const rows = await db.app.findMany({ where: { urn: { in: [...byUrn.keys()] }, uninstalledAt: null }, select: { urn: true } });
    return rows.map((r) => byUrn.get(r.urn)).filter((c): c is string => c !== undefined);
  };
}
