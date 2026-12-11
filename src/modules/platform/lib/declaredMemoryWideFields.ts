/**
 * The memory-wide fields a memory's host Agent declares (#910; #6153: moved up from `core/lib/memoryDataView.ts`, body
 * unchanged). `core` owns the per-person layout of a memory's `data` node and asks which flat fields everyone shares
 * through its slot `sharedDataFields` (`core/needs.ts`); the declaration lives in the Agent's definition, which is
 * `platform`'s, so `platform` answers. The composition fills the slot with {@link declaredMemoryWideFields}.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { RESERVED_KEYS, type DataHostMemory } from '../../core/lib/memoryDataView.js';
import { parseExtractionField } from './chatExtraction.js';
import { isAgentInstalledAndLicensed } from './appAgent.js';

/**
 * Field names the host Agent's extraction specs declare memory-wide.
 *
 * A name counts only when EVERY declaration of it says `memory.`: if one stage
 * declares `memory.industry` and another plain `industry`, the field is
 * ambiguous and stays personal. Both the write path and the read path use this
 * one function, so a value is never filed under one rule and read under
 * another.
 *
 * The declarations live in the Agent's definition, so they are read only while
 * the memory's HOME App has that Agent installed and licensed (#4038 C1). A
 * null App, an uninstall or a lapsed licence yields the empty set, for every
 * caller alike (no manager arm). Stored flat values stay; only fields listed in
 * `memoryWideKeys` keep reading for everyone.
 */
export async function declaredMemoryWideFields(
  db: PrismaClient,
  memory: DataHostMemory,
): Promise<Set<string>> {
  const agentId = memory.sharedMemoryOfAgentId ?? memory.userMemoryOfAgentId;
  if (!agentId || !memory.appId) return new Set();
  if (!(await isAgentInstalledAndLicensed(db, memory.appId, agentId))) return new Set();
  const systemMemoryId = await hostAgentSystemMemoryId(db, memory);
  if (!systemMemoryId) return new Set();
  const nodes = await db.node.findMany({
    where: {
      memoryId: systemMemoryId,
      deletedAt: null,
      OR: [{ loc: 'config' }, { loc: { startsWith: 'conversations:' } }],
    },
    select: { data: true },
  });
  const memoryWide = new Set<string>();
  const personal = new Set<string>();
  for (const node of nodes) {
    const data = node.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') continue;
    for (const key of ['agentExtractionSpec', 'extractionSpec']) {
      const specs = data[key];
      if (!Array.isArray(specs)) continue;
      for (const spec of specs) {
        const field = (spec as { field?: unknown } | null)?.field;
        if (typeof field !== 'string') continue;
        const parsed = parseExtractionField(field);
        (parsed.destination === 'memory' ? memoryWide : personal).add(parsed.name);
      }
    }
  }
  for (const name of personal) memoryWide.delete(name);
  for (const name of RESERVED_KEYS) memoryWide.delete(name);
  return memoryWide;
}

async function hostAgentSystemMemoryId(
  db: PrismaClient,
  memory: DataHostMemory,
): Promise<string | null> {
  const agentId = memory.sharedMemoryOfAgentId ?? memory.userMemoryOfAgentId;
  if (!agentId) return null;
  const agent = await db.agent.findUnique({
    where: { id: agentId },
    select: { systemMemoryId: true },
  });
  return agent?.systemMemoryId ?? null;
}
