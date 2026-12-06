// #5300 item 2: the derived doors' probes, one indexed query per batch of exact candidates (see derivedSlug.ts,
// DERIVED_SLUG_PROBE_BATCH). Each counts every row that holds a candidate, live or soft-deleted, so a derived slug
// never takes a deleted holder's address (the #5203 gate's choice for these doors, section 3; createMemoryInApp
// personal/private follows hrn:node:hadronmemory.com:specs:cor:dmo:060:20 R6 instead and does not come through here).
//
// #5609 (Holger, 2026-11-30, D-2026-11-30-R9 arm A, hrn:node:hadronmemory.com:specs:cor:urn:030:01 rule 2): a derived
// slug also skips an address the URN alias map still forwards. Every probe here, and mintMemoryUrnV2's, adds
// {@link aliasedAmong}. A slug the caller supplies does not come through here and may still reuse such an address.

import type { Prisma } from '../../../generated/prisma/index.js';
import type { TakenAmong } from '../../core/lib/derivedSlug.js';
import { normalizeUrnForLookup } from '../../../shared/lib/urn.js';

type ProbeDb = Pick<Prisma.TransactionClient, 'memory' | 'agent' | 'app' | 'urnAlias'>;
type AliasedEntity = 'MEMORY' | 'AGENT' | 'APP';

/**
 * #5609: the URNs among `urns` that an alias row of `entityType` still forwards. An alias forwards only while its entity
 * row exists and passes `live` (the door's own holder predicate: any row for a memory or an Agent, live or soft-deleted,
 * as the direct probe counts them; the active index for an App). An alias to a hard-deleted row forwards nowhere and
 * holds nothing (the #5183 precedent, findUrnBlockers in resolvers.mutation.appMemory.ts). Two queries per call.
 * Returns the URNs exactly as given, so a caller maps them back through its own candidate map.
 */
export async function aliasedAmong(
  db: Pick<ProbeDb, 'urnAlias' | 'memory' | 'agent' | 'app'>,
  entityType: AliasedEntity,
  urns: string[],
): Promise<string[]> {
  if (urns.length === 0) return [];
  const byLookup = new Map(urns.map((u) => [normalizeUrnForLookup(u), u]));
  const aliases = await db.urnAlias.findMany({
    where: { entityType, urn: { in: [...byLookup.keys()] } },
    select: { urn: true, entityId: true },
  });
  if (aliases.length === 0) return [];
  const ids = [...new Set(aliases.map((a) => a.entityId))];
  const where = { id: { in: ids } };
  const rows: Array<{ id: string }> = entityType === 'MEMORY'
    ? await db.memory.findMany({ where, select: { id: true } })
    : entityType === 'AGENT'
      ? await db.agent.findMany({ where, select: { id: true } })
      : await db.app.findMany({ where: { ...where, uninstalledAt: null }, select: { id: true } });
  const present = new Set(rows.map((r) => r.id));
  const out: string[] = [];
  for (const a of aliases) {
    const urn = byLookup.get(a.urn);
    if (urn !== undefined && present.has(a.entityId)) out.push(urn);
  }
  return out;
}

/**
 * The candidates whose `<root>:<candidate><suffix>` some memory holds as its `urn` or its `legacyUrn`, or that a MEMORY
 * alias still forwards (#5609).
 */
export function memoryTakenAmong(db: Pick<ProbeDb, 'memory' | 'agent' | 'app' | 'urnAlias'>, root: string, suffix = ''): TakenAmong {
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
    for (const urn of await aliasedAmong(db, 'MEMORY', urns)) taken.push(byUrn.get(urn)!);
    return taken;
  };
}

/**
 * The candidates whose `<root>:<candidate>` an Agent holds or an AGENT alias still forwards (#5609), and, when the door
 * provisions the system memory, whose `<root>:<candidate>-system` a memory holds or a MEMORY alias forwards.
 */
export function agentTakenAmong(db: ProbeDb, root: string, opts: { systemMemory: boolean }): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}`, c]));
    const urns = [...byUrn.keys()];
    const rows = await db.agent.findMany({ where: { urn: { in: urns } }, select: { urn: true } });
    const taken = rows.map((r) => byUrn.get(r.urn)).filter((c): c is string => c !== undefined);
    for (const urn of await aliasedAmong(db, 'AGENT', urns)) taken.push(byUrn.get(urn)!);
    if (opts.systemMemory) taken.push(...await memoryTakenAmong(db, root, '-system')(candidates));
    return taken;
  };
}

/**
 * The candidates whose `<root>:<candidate>` an App holds on the active index (`uninstalled_at IS NULL`,
 * apps_urn_active_uniq), or that an APP alias forwards to an App on that index (#5609).
 */
export function appTakenAmong(db: ProbeDb, root: string): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}`, c]));
    const urns = [...byUrn.keys()];
    const rows = await db.app.findMany({ where: { urn: { in: urns }, uninstalledAt: null }, select: { urn: true } });
    const taken = rows.map((r) => byUrn.get(r.urn)).filter((c): c is string => c !== undefined);
    for (const urn of await aliasedAmong(db, 'APP', urns)) taken.push(byUrn.get(urn)!);
    return taken;
  };
}
