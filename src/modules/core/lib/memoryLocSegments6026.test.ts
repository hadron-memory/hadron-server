/**
 * #6026 (slice 2 of #5888): a memoryLocSegments read narrowed to node type 'system' takes the system-only
 * partial index, so it visits the system rows and not every other-type row under the prefix.
 *
 * - Lockstep: the migration and post-push.sql carry the identical statement.
 * - Rows visited: EXPLAIN (ANALYZE) of the application's own statement (a custom plan, as Prisma runs it) with
 *   3,000 chat-message rows and 10 system rows under one prefix. Red without the index: every scan of nodes is
 *   the all-types index and each pass filters out the 3,000 chat rows.
 * - Controls: another type keeps its older index; a mixed list still answers (the all-types fallback).
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { locSegmentsWalkSql, readLocSegments } from './memoryLocSegments.js';

const INDEX = 'nodes_memory_segment_key_system_idx';
const root = new URL('../../../../prisma/', import.meta.url);
const statementOf = (sql: string): string => {
  const m = sql.match(new RegExp(`CREATE INDEX IF NOT EXISTS ${INDEX}\\b[^;]*;`));
  if (!m) throw new Error(`no ${INDEX} statement`);
  return m[0];
};

describe('#6026 system-only segment index: lockstep', () => {
  const migration = statementOf(readFileSync(new URL('migrations/20261203090000_nodes_segment_key_system_index/migration.sql', root), 'utf8'));
  const postPush = statementOf(readFileSync(new URL('post-push.sql', root), 'utf8'));

  it('the migration and post-push.sql carry the identical statement', () => {
    expect(postPush).toBe(migration);
  });

  it('the index holds exactly the live, non-empty-loc system rows, keyed like the segment walk', () => {
    expect(migration).toContain(`ON nodes (memory_id, ((replace(loc, ':', chr(1))) COLLATE "C"))`);
    expect(migration.endsWith(`WHERE deleted_at IS NULL AND node_type = 'system' AND loc <> '';`)).toBe(true);
  });
});

type PlanNode = {
  'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Loops'?: number;
  'Rows Removed by Filter'?: number; Plans?: PlanNode[];
};
const flatten = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(flatten)];

describe('#6026 narrowed to system: rows visited', () => {
  let memoryId: string;

  beforeAll(async () => {
    await cleanDb(db);
    memoryId = ((await createDbOrgAndGraph(db, { orgName: 'seg-6026', graphName: 'seg6026/m' })).graph as { id: string }).id;
    const base = { memoryId, name: 'n' };
    await db.node.createMany({
      data: [
        ...Array.from({ length: 3000 }, (_, i) => ({
          ...base, id: generateId(), loc: `chat:m${String(i).padStart(5, '0')}`, nodeType: 'chat-message',
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          ...base, id: generateId(), loc: `chat:s${String(i).padStart(5, '0')}`, nodeType: 'system',
        })),
        { ...base, id: generateId(), loc: 'chat:t00001', nodeType: 'task' },
      ],
    });
    await db.$executeRawUnsafe('ANALYZE nodes');
  });

  // Reachability, independent of density (as memoryLocSegments2836.test.ts): which index the planner PREFERS follows the
  // indexes' page density and the table statistics, and earlier files in a worker leave both differently (a mostly empty
  // partial index is priced above the full one whatever the query says). So the older indexes that could also serve the
  // read are dropped inside a transaction that is rolled back, and sequential and bitmap scans are off: a predicate the
  // planner cannot prove implies the partial index's WHERE clause then leaves no index scan of it, and the pin fails.
  class Rollback extends Error {}
  const explain = async (nodeTypes: string[], drop: string[]) => {
    const q = locSegmentsWalkSql({ memoryIds: [memoryId], excludeNodeIds: [], parent: 'chat', limit: 20, after: null, nodeTypes });
    let scans: PlanNode[] = [];
    await db.$transaction(async (tx) => {
      for (const idx of drop) await tx.$executeRawUnsafe(`DROP INDEX IF EXISTS ${idx}`);
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_bitmapscan = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_sort = off');
      const rows = await tx.$queryRaw<Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>>(
        Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${q}`);
      scans = flatten(rows[0]['QUERY PLAN'][0].Plan).filter((n) => n['Relation Name'] === 'nodes' && (n['Actual Loops'] ?? 0) > 0);
      throw new Rollback();
    }, { timeout: 30_000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
    return scans;
  };

  it('a system-only read scans the system index on every executed leg and filters out no chat row', async () => {
    // Only the system index may serve a read narrowed to system: the all-types and full indexes are out of the planner's choice.
    const scans = await explain(['system'], ['nodes_memory_segment_key_all_types_idx', 'nodes_memory_segment_key_idx']);
    expect(scans.length).toBeGreaterThan(0);
    for (const s of scans) expect(s['Index Name']).toBe(INDEX);
    const removed = scans.reduce((sum, s) => sum + (s['Rows Removed by Filter'] ?? 0) * (s['Actual Loops'] ?? 1), 0);
    expect(removed).toBeLessThanOrEqual(20);
  });

  it('control: another type is still served by its older index, and the answer is right', async () => {
    const scans = await explain(['task'], ['nodes_memory_segment_key_all_types_idx', 'nodes_memory_segment_key_idx', INDEX]);
    expect(scans.length).toBeGreaterThan(0);
    for (const s of scans) expect(s['Index Name']).toBe('nodes_memory_segment_key_eligible_idx');
    const page = await readLocSegments(db, { memoryIds: [memoryId], excludeNodeIds: [], parent: 'chat', limit: 50, after: null, nodeTypes: ['task'] });
    expect(page.items.map((i) => i.segment)).toEqual(['t00001']);
  });

  it('the system read returns the same segments the index-free path would', async () => {
    const page = await readLocSegments(db, { memoryIds: [memoryId], excludeNodeIds: [], parent: 'chat', limit: 50, after: null, nodeTypes: ['system'] });
    expect(page.items.map((i) => i.segment)).toEqual(Array.from({ length: 10 }, (_, i) => `s${String(i).padStart(5, '0')}`));
    const mixed = await readLocSegments(db, { memoryIds: [memoryId], excludeNodeIds: [], parent: 'chat', limit: 50, after: null, nodeTypes: ['system', 'task'] });
    expect(mixed.items).toHaveLength(11);
  });
});
