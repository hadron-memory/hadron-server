/** #1591: per-node minting, its status reads, the backfill, and permanence switched off. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, seedRootNode } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/mirrorNodeMove.js', () => ({
  mirrorNodeMoveToGit: vi.fn().mockResolvedValue(undefined),
}));

let admin: { id: string };
let writer: { id: string };
let reader: { id: string };
let org: { id: string; urn: string };
let memory: { id: string; urn: string };

type Finding = { kind: string; loc: string };
const as = (userId = admin.id): Context => ({ db, userId, roles: [] });
const spec = (loc: string, extra: Record<string, unknown> = {}) => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: loc, content: `Body of ${loc}.`, role: 'spec', nodeType: 'info', tags: ['spec'], ...extra },
});
const approveAll = (userId = admin.id) =>
  resolvers.Mutation.approveMemoryNodes(null, { memoryRef: memory.id }, as(userId));
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message;
  }
};
const rowOf = (id: string) => db.node.findUniqueOrThrow({ where: { id } });
const mintStatusOf = async (id: string) => resolvers.Node.mintStatus(await rowOf(id), {}, as());

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Mint Org', urn: 'mint1591.example' } });
  admin = await db.user.create({ data: { githubId: 159201, githubUsername: 'mint-admin', handle: 'mint-admin', roles: [] } });
  writer = await db.user.create({ data: { githubId: 159202, githubUsername: 'mint-writer', roles: [] } });
  reader = await db.user.create({ data: { githubId: 159203, githubUsername: 'mint-reader', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: reader.id, role: 'READER' },
  ] });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs' }, as());
  await seedRootNode(db, memory.id, 'specs');
});





describe('#6252 approveMemoryNodes includes historical mint records', () => {
  it('approves every eligible live node', async () => {
    const minted = await spec('pas:010', { mintedAt: new Date(), mintedByInfo: 'test', mintedRevNo: 1, mintedHash: 'h' });
    await spec('pas:020');
    const result = await approveAll();
    expect(result.approved.map((r: { loc: string }) => r.loc).sort()).toEqual(['pas:010', 'pas:020', 'specs']);
    expect((await rowOf(minted.id)).approvedRevNo).not.toBeNull();
  });
});







describe('the #1591 backfill migration', () => {
  /** The migration's UPDATE statements, run against seeded rows. */
  const backfill = async () => {
    const sql = readFileSync(
      fileURLToPath(new URL('../../../../prisma/migrations/20261001030000_node_minting/migration.sql', import.meta.url)),
      'utf8',
    );
    const statements = sql.split(';').map((s) => s.replace(/--[^\n]*\n/g, '').trim()).filter((s) => s.startsWith('UPDATE'));
    expect(statements).toHaveLength(2);
    for (const statement of statements) await db.$executeRawUnsafe(statement);
  };

  it('mints a never-draft memory at creation, a stamped corpus at its mint, and leaves an unminted draft alone', async () => {
    // #5063 PR 2 dropped the three legacy columns this migration reads. Rebuild that historical shape on
    // this worker's own database for the test (the migration's statements are unqualified and read
    // `memories`), set the stamps by raw SQL, and drop the columns again afterwards.
    await db.$executeRawUnsafe(`ALTER TABLE memories ADD COLUMN corpus_draft BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN corpus_minted_at TIMESTAMP(3), ADD COLUMN corpus_minted_by TEXT`);
    try {
      const created = new Date('2026-01-01T00:00:00.000Z');
      const stampedAt = new Date('2026-06-01T00:00:00.000Z');
      const plain = await spec('pas:010', { createdAt: created });
      const stamped = await db.memory.create({ data: {
        id: generateId(), organizationId: org.id, urn: `${org.urn}:stamped`, name: 'stamped', class: 'knowledge', visibility: 'ORGANIZATION',
      } });
      await db.$executeRaw`UPDATE memories SET corpus_minted_at = '2026-06-01 00:00:00', corpus_minted_by = ${admin.id} WHERE id = ${stamped.id}`;
      const early = await db.node.create({ data: { id: generateId(), memoryId: stamped.id, loc: 'a', name: 'a', createdAt: created } });
      const late = await db.node.create({ data: { id: generateId(), memoryId: stamped.id, loc: 'b', name: 'b', createdAt: new Date('2026-07-01T00:00:00.000Z') } });
      const byClient = await db.memory.create({ data: {
        id: generateId(), organizationId: org.id, urn: `${org.urn}:by-client`, name: 'by-client', class: 'knowledge', visibility: 'ORGANIZATION',
      } });
      await db.$executeRaw`UPDATE memories SET corpus_minted_at = '2026-06-01 00:00:00', corpus_minted_by = 'github:someone' WHERE id = ${byClient.id}`;
      const clientNode = await db.node.create({ data: { id: generateId(), memoryId: byClient.id, loc: 'a', name: 'a' } });
      const draft = await db.memory.create({ data: {
        id: generateId(), organizationId: org.id, urn: `${org.urn}:draft`, name: 'draft', class: 'knowledge', visibility: 'ORGANIZATION',
      } });
      await db.$executeRaw`UPDATE memories SET corpus_draft = true WHERE id = ${draft.id}`;
      const drafted = await db.node.create({ data: { id: generateId(), memoryId: draft.id, loc: 'a', name: 'a' } });

      await backfill();

      expect(await rowOf(plain.id)).toMatchObject({ mintedAt: created, mintedByInfo: 'backfill', mintedBy: null, mintedRevNo: null, mintedHash: null });
      expect(await rowOf(early.id)).toMatchObject({ mintedAt: stampedAt, mintedBy: admin.id, mintedByInfo: null });
      // Added after the corpus was minted: permanent from its creation.
      expect((await rowOf(late.id)).mintedAt).toEqual(new Date('2026-07-01T00:00:00.000Z'));
      expect(await rowOf(clientNode.id)).toMatchObject({ mintedBy: null, mintedByInfo: 'github:someone' });
      expect((await rowOf(drafted.id)).mintedAt).toBeNull();
      // The migration keeps the record, while the compatibility status ignores it.
      expect(await mintStatusOf(plain.id)).toMatchObject({ minted: false, revision: null, hash: null, mintedByInfo: null });
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE memories DROP COLUMN corpus_draft, DROP COLUMN corpus_minted_at, DROP COLUMN corpus_minted_by');
    }
  });
});
