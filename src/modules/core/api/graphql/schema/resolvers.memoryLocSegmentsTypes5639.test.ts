/**
 * #5639 (cor:api:090:05, D-2026-11-30-R4): memoryLocSegments shows every node type by default and takes a
 * `nodeTypes` list that narrows the read. Soft-deleted and comment nodes stay out; the list validates like
 * findNodes' `filter.nodeTypes` (cor:api:090:02).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const admin = (): Context => ({ db, roles: ['ADMIN'], userId: 'admin-5639' } as Context);
const segs = (args: Record<string, unknown>) => (resolvers.Query as any).memoryLocSegments(null, args, admin());
const names = (page: any): string[] => page.items.map((i: any) => i.segment);

let M: { id: string };
const mk = (loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: M.id, loc, name: loc, ...extra } as any });

beforeEach(async () => {
  await cleanDb(db);
  M = (await createDbOrgAndGraph(db, { orgName: 'seg-5639', graphName: 'seg5639/m' })).graph as any;
});

describe('#5639: every node type by default', () => {
  it('a branch made only of system nodes appears, with hasNode', async () => {
    await mk('conversations', { nodeType: 'system' });
    await mk('conversations:c1', { nodeType: 'system' });
    await mk('doc');
    const root = await segs({ memoryRefs: [M.id], parentLoc: '' });
    expect(root.items).toEqual([
      { segment: 'conversations', hasNode: true, memoryId: M.id },
      { segment: 'doc', hasNode: true, memoryId: M.id },
    ]);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'conversations' }))).toEqual(['c1']);
  });

  it('a branch made only of chat-message nodes appears at the root and below', async () => {
    await mk('team-chat', { nodeType: 'chat' });
    for (let i = 1; i <= 3; i++) await mk(`team-chat:messages:00${i}`, { nodeType: 'chat-message', seq: i });
    await mk('0chat:messages:001', { nodeType: 'chat-message' });
    await mk('p:0msgs:001', { nodeType: 'chat-message' });
    await mk('p:real');
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '' }))).toEqual(['0chat', 'p', 'team-chat']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'team-chat' }))).toEqual(['messages']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'team-chat:messages' }))).toEqual(['001', '002', '003']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'p' }))).toEqual(['0msgs', 'real']);
  });

  it('soft-deleted and comment nodes stay out', async () => {
    await mk('gone:x', { deletedAt: new Date() });
    await mk('sys', { nodeType: 'system' });
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '' }))).toEqual(['sys']);
  });
});

describe('#5639: the nodeTypes list narrows the read', () => {
  beforeEach(async () => {
    await mk('sysonly:x', { nodeType: 'system' });
    await mk('chatonly:m:1', { nodeType: 'chat-message' });
    await mk('mixed:a', { nodeType: 'system' });
    await mk('mixed:b');
    await mk('plain:x');
  });

  it('a branch whose nodes are all of other types is absent; a branch with one listed type appears', async () => {
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['info'] }))).toEqual(['mixed', 'plain']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['system'] }))).toEqual(['mixed', 'sysonly']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['chat-message', 'system'] }))).toEqual(['chatonly', 'mixed', 'sysonly']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'mixed', nodeTypes: ['system'] }))).toEqual(['a']);
  });

  it('null is omitted: every type', async () => {
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: null }))).toEqual(['chatonly', 'mixed', 'plain', 'sysonly']);
  });

  it.for([
    ['an empty list', []],
    ['the comment type', ['info', 'comment']],
    ['more than 20 entries', Array.from({ length: 21 }, (_, i) => `t${i}`)],
    ['a non-string entry', [1]],
  ] as const)('%s is BAD_USER_INPUT', async ([, list]) => {
    await expect(segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: list })).rejects.toMatchObject({
      extensions: { code: 'BAD_USER_INPUT' },
    });
  });

  it('a list naming a type no node has is the empty page; a hostile entry is data, never SQL', async () => {
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['no-such-type'] }))).toEqual([]);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ["x'); DROP TABLE nodes; --"] }))).toEqual([]);
    expect((await segs({ memoryRefs: [M.id], parentLoc: '' })).items.length).toBe(4);
  });

  it('paging a narrowed read returns each row once', async () => {
    const p1 = await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['info', 'system'], limit: 2 });
    expect(p1.hasMore).toBe(true);
    const p2 = await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['info', 'system'], limit: 2, after: p1.endCursor });
    expect([...names(p1), ...names(p2)]).toEqual(['mixed', 'plain', 'sysonly']);
  });
});
