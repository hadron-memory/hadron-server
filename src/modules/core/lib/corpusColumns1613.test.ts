/** #5063 retained compatibility pins: the removed corpus column and the spec-replace plan hash. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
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
