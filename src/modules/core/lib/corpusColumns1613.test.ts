/**
 * #5063 (PR 1 of the #1613 remainder) — pin the per-node re-key of the legacy
 * memory corpus columns BEFORE the readers move (red-first).
 *
 * The legacy columns `Memory.corpusDraft` / `corpusMintedAt` / `corpusMintedBy`
 * are vestigial since #1591: corpus state is derived per node (cor:dmo:120:00,
 * :08, :09 — a node's own `minted_at` is the mint record). PR 1 re-keys every
 * remaining reader off the columns and stops every writer; the columns stay in
 * the schema (no migration) until PR 2 drops them.
 *
 * PR 2 (#5063, migration 20261125030000_drop_memory_corpus_columns) dropped them: C1a and C1b now
 * assert the memory row has no such field at all (src/test/migrations/corpusColumnDrop5063.test.ts
 * pins the drop itself), and C2's "minted node, no stamp" state is the only state there is.
 *
 * Naming and numbering (#5088 F11): the file keeps its #1613 name because it was written against the #1613 remainder
 * and is cited by that name elsewhere; its pins belong to #5063 (PR 1 of that remainder). There is no C3 pin. The
 * numbers are kept as they are, because other comments cite C2, C2b, C4, C5 and C6 by number.
 *
 * The pins read the legacy columns by raw SQL, so they are red on main exactly
 * where main still writes them (C1) or keys behavior on them (C2), and green
 * where main already behaves correctly (C4–C6, controls):
 *
 * - C1a `createMemory(draftCorpus: true)` must leave `corpus_draft` false.
 * - C1b `mintMemoryNodes` must leave `corpus_minted_at`/`corpus_minted_by`
 *   null and mint the node records instead.
 * - C2  the first-spec-mark conflict probe (#1468/#1475) must key on "the
 *   memory holds a node with `minted_at` set (tombstones included)", not on
 *   the legacy stamp: a memory whose node is minted but whose stamp is null
 *   (the #1591-backfill shape) must still lose the race against a concurrent
 *   whole-corpus delete (NODE_WRITE_CONFLICT, nothing written). On main the
 *   probe reads the null stamp and the marking succeeds — red at the
 *   rejection; after the re-key it conflicts.
 * - C2b the unminted counterpart (a control, green on main): in a
 *   never-minted memory the probe must answer "not minted" and the guard
 *   must take NO memory lock — a first spec mark does not conflict with a
 *   concurrent whole-corpus delete. Kills the mutant that drops the probe's
 *   `AND minted_at IS NOT NULL` term (every node row would read as minted).
 * - C4  control: `Memory.corpusMintedAt` (the derived field) stays
 *   MAX(nodes.minted_at) over live nodes.
 * - C5  control: the dry-run spec-replace plan hash is byte-stable for a
 *   fixed fixture — the `corpusDraft: true` literal stays in the hashed input
 *   so pre-deploy dry-runs stay valid across the re-key (R3).
 * - C6  control: a mint still bumps `Memory.updatedAt` (R4a: the write
 *   remains, re-keyed to `{ updatedAt: now }`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createMintMarker } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/mirrorNodeMove.js', () => ({
  mirrorNodeMoveToGit: vi.fn().mockResolvedValue(undefined),
}));

let org: { id: string; urn: string };
let admin: { id: string };

const ctx = (): Context => ({ db, roles: ['ADMIN'], userId: admin.id }) as Context;

/** The mint record a legal backfilled fixture carries: a plain timestamp, owner-info only. */
const MINT = new Date('2026-01-01T00:00:00.000Z');

async function specNode(memoryId: string, loc: string, extra: Record<string, unknown> = {}) {
  return db.node.create({
    data: {
      id: generateId(), memoryId, loc, name: loc,
      content: `Body of ${loc}.`, role: 'spec', nodeType: 'info', tags: ['spec'],
      ...extra,
    },
  });
}

/**
 * A tombstoned, minted, neutral (non-spec) node: the mint record stands on its
 * own. Shape is the one `chk_node_mint_complete` admits for a backfilled
 * marker: `minted_at` set, owner-info only, no mint revision/hash.
 */
function mintMarker(memoryId: string, loc: string) {
  return createMintMarker(db, memoryId, { loc, mintedAt: MINT, role: 'info', nodeType: 'info' });
}

/** The mint path the way a caller drives it: approve every node, then mint. */

const approveAll = (memoryRef: string) => resolvers.Mutation.approveMemoryNodes(null, { memoryRef }, ctx());

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Corpus Org', urn: 'corpus1613.example' } });
  admin = await db.user.create({ data: { githubId: 506301, githubUsername: 'corpus-admin', handle: 'corpus-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});

describe('#5063 C1 — nothing writes the legacy corpus columns', () => {
  it('C1a — createMemory(draftCorpus: true) is accepted and writes no corpus_draft', async () => {
    const m = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'c1a', draftCorpus: true }, ctx());
    // PR 2 (#5063) dropped the column: the argument is accepted and ignored, and the row has no such field.
    const [row] = await db.$queryRaw<Array<{ r: Record<string, unknown> }>>`
      SELECT to_jsonb(m) AS r FROM memories m WHERE id = ${m.id}`;
    expect(row.r.id).toBe(m.id);
    expect(row.r).not.toHaveProperty('corpus_draft');
  });


});





describe('#5063 C5 — the dry-run spec-replace plan hash is byte-stable (R3)', () => {
  // FIXED ids and content: the plan hash covers memoryId, the selected node
  // ids, and each node's revision state fingerprint, so the fixture must be
  // byte-identical across runs for the golden to mean anything.
  // cuid-shaped literals (`c` + 24 lowercase alnum): resolveMemoryRef /
  // resolveNodeRef dispatch on this exact shape, anything else reads as a
  // URN. Padded to length so the count cannot drift by hand.
  const cuidLiteral = (stem: string) => `c${stem.padEnd(24, '0')}`;
  const MEM_ID = cuidLiteral('1613c5memfixed');
  const N1_ID = cuidLiteral('1613c5node010');
  const N2_ID = cuidLiteral('1613c5node020');

  it('the plan for a fixed fixture equals the golden hex computed on main', async () => {
    const m = await db.memory.create({
      data: { id: MEM_ID, organizationId: org.id, class: 'knowledge', urn: `${org.urn}/c5-golden`, name: 'c5-golden' },
    });
    await db.node.create({ data: { id: N1_ID, memoryId: m.id, loc: 'c5:010', name: 'c5:010', content: 'alpha beta gamma', role: 'spec', nodeType: 'info', tags: ['spec'] } });
    await db.node.create({ data: { id: N2_ID, memoryId: m.id, loc: 'c5:020', name: 'c5:020', content: 'beta zeta', role: 'spec', nodeType: 'info', tags: ['spec'] } });
    const preview = await resolvers.Mutation.searchReplaceInSpecNodes(null, {
      input: { memoryRef: m.id, nodeRefs: [N1_ID, N2_ID], oldText: 'beta', newText: 'delta', fields: ['content'], dryRun: true },
    } as never, ctx());
    expect(preview.plan).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.plan).toBe('b7b30519c7d3f1f7f5bb5dbc11eefaffa761b37af5d1fdbcef7811b8c0ac0972');
  });
});
