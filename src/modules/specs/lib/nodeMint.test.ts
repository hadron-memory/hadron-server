/** Bulk approval after #6252. The #1591 backfill replay left with the mint columns (#6254). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, seedRootNode } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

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

const as = (userId = admin.id): Context => ({ db, userId, roles: [] });
const spec = (loc: string, extra: Record<string, unknown> = {}) => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: loc, content: `Body of ${loc}.`, role: 'spec', nodeType: 'info', tags: ['spec'], ...extra },
});
const approveAll = (userId = admin.id) =>
  resolvers.Mutation.approveMemoryNodes(null, { memoryRef: memory.id }, as(userId));
const rowOf = (id: string) => db.node.findUniqueOrThrow({ where: { id } });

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

describe('#6252 approveMemoryNodes approves every eligible node', () => {
  it('approves every eligible live node', async () => {
    const first = await spec('pas:010');
    await spec('pas:020');
    const result = await approveAll();
    expect(result.approved.map((r: { loc: string }) => r.loc).sort()).toEqual(['pas:010', 'pas:020', 'specs']);
    expect((await rowOf(first.id)).approvedRevNo).not.toBeNull();
  });
});
