/** #2063 replacement P4: retain ONE newest qualifying revision, not all covered siblings. */
import { beforeEach, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { revisionsExemptFromPruning } from './nodeRevisionSnapshot.js';
import { resolveNodeContent, BROKEN_INCLUDE_NOTICE } from './includes/resolveNodeContent.js';
import { newestApprovedRevisionOf } from './nodeApproval.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
let userId: string;
let memoryId: string;
const ctx = (): Context => ({ db, userId, roles: [] });
const edit = (id: string, input: Record<string, unknown>) => resolvers.Mutation.updateNode(null, { input: { ref: id, ...input } }, ctx());
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Prune Test', urn: 'prune2063.example' } });
  const user = await db.user.create({ data: { githubId: 206301, githubUsername: 'prune2063', handle: 'prune2063', roles: [] } });
  userId = user.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  const memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'prune2063' }, ctx());
  memoryId = memory.id;
});
async function node(loc: string) {
  return db.node.create({ data: { id: generateId(), memoryId, loc, name: 'Stable title', content: 'approved text' } });
}
it('keeps the newest covered non-carrier through a small cap, but prunes older covered siblings', async () => {
  const n = await node('covered');
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx()); // carrier 1
  await edit(n.id, { tags: ['a'] }); // covered 2
  await edit(n.id, { tags: ['b'] }); // covered 3
  await edit(n.id, { content: 'unapproved' }); // snapshot 3
  expect((await newestApprovedRevisionOf(db, n.id)).found?.revNo).toBe(3);
  expect([...await revisionsExemptFromPruning(db, n.id, memoryId)]).toEqual(expect.arrayContaining([1, 3]));
  await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 1 } });
  for (let i = 0; i < 4; i++) await edit(n.id, { content: `ordinary ${i}` });
  const rows = await db.nodeRevision.findMany({ where: { nodeId: n.id }, select: { revNo: true } });
  const kept = rows.map(r => r.revNo);
  expect(kept).toContain(1);
  expect(kept).toContain(3);
  expect(kept).not.toContain(2);
  expect(kept.length).toBe(3); // carrier + newest covered + cap
  expect((await newestApprovedRevisionOf(db, n.id)).found?.revNo).toBe(3);
});
// #5481 restated: this pinned that the approved text coming BACK (revision 4, with no approval of its own) took over the
// exemption from revision 2, because revision 1's record covered its text. A revision is now approved only by the record
// at it, so the repeat changes nothing; what replaces the extra exemption is a later revision an approval is recorded at.
it('the approved text coming back does not move the exemption; a later APPROVED revision replaces it (#5481)', async () => {
  const n = await node('replacement');
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx());
  await edit(n.id, { tags: ['a'] });
  await edit(n.id, { content: 'different' }); // snapshot 2: the approval was in force at it
  expect([...await revisionsExemptFromPruning(db, n.id, memoryId)]).toContain(2);
  await edit(n.id, { content: 'approved text' }); // live 4: the approved text again, no approval recorded at it
  await edit(n.id, { content: 'different again' }); // snapshot 4 carries nothing
  const exempt = [...await revisionsExemptFromPruning(db, n.id, memoryId)];
  expect(exempt).toContain(2);
  expect(exempt).not.toContain(4);
  await edit(n.id, { content: 'approved text' }); // live 6
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx()); // recorded AT revision 6
  await edit(n.id, { tags: ['b'] }); // snapshot 6 holds its own record; live 7
  await edit(n.id, { content: 'different a third time' }); // snapshot 7: the newest approved revision
  const after = [...await revisionsExemptFromPruning(db, n.id, memoryId)];
  expect(after).toEqual(expect.arrayContaining([1, 6, 7]));
  expect(after).not.toContain(2);
});
it('never-approved revisions add no exemption and ordinary history still prunes', async () => {
  const n = await node('ordinary');
  await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 1 } });
  for (let i = 0; i < 4; i++) await edit(n.id, { content: `ordinary ${i}` });
  expect((await revisionsExemptFromPruning(db, n.id, memoryId)).size).toBe(0);
  expect(await db.nodeRevision.count({ where: { nodeId: n.id } })).toBe(1);
});

it('retention does not mistake the serving scan budget for no approved revision', async () => {
  const n = await node('beyond-budget');
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx());
  await edit(n.id, { tags: ['covered'] });
  await edit(n.id, { content: 'unapproved' }); // approved non-carrier snapshot 2
  // Seed unrelated retained revisions directly: the helper must examine more
  // than the read surface's 100-candidate budget without changing that default.
  await db.nodeRevision.createMany({ data: Array.from({ length: 105 }, (_, i) => ({
    id: generateId(), nodeId: n.id, memoryId, loc: n.loc, name: n.name,
    content: `not approved ${i}`, tags: [], revNo: i + 10,
  })) });
  await db.node.update({ where: { id: n.id }, data: { revSeq: 120 } });
  expect(await newestApprovedRevisionOf(db, n.id)).toMatchObject({ found: null, truncated: true });
  expect([...await revisionsExemptFromPruning(db, n.id, memoryId)]).toContain(2);
});
it('encrypted qualification is not revived by the new exemption', async () => {
  const n = await node('encrypted');
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx());
  await edit(n.id, { tags: ['covered'] });
  await edit(n.id, { content: 'unapproved' });
  await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: true, vectorIndexEnabled: false } });
  const exempt = [...await revisionsExemptFromPruning(db, n.id, memoryId)];
  expect(exempt).toContain(1); // carrier rule remains independent
  expect(exempt).not.toContain(2); // no decryption/qualification scan
});

it('a live or soft-deleted plain-pin includer grants no exemption and a pruned pin is broken', async () => {
  const target = await node('plain-target');
  const source = await db.node.create({ data: { id: generateId(), memoryId, loc: 'plain-source', name: 'Source', content: '{{> plain-target rev=1}}' } });
  await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 1 } });
  await edit(target.id, { content: 'second' });
  await db.node.update({ where: { id: source.id }, data: { deletedAt: new Date() } });
  await edit(target.id, { content: 'third' });
  expect(await db.nodeRevision.count({ where: { nodeId: target.id, revNo: 1 } })).toBe(0);
  await db.node.update({ where: { id: source.id }, data: { deletedAt: null } });
  expect(await resolveNodeContent(ctx(), source)).toContain(BROKEN_INCLUDE_NOTICE);
});


it('#2751 bounds absence work at a real cap write without changing ordinary pruning', async () => {
  const n = await node('never-approved-work');
  await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 200 } });
  for (let i = 0; i < 35; i++) await edit(n.id, { content: `ordinary ${i}` });
  await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 3 } });
  const before = await db.nodeRevision.findMany({ where: { nodeId: n.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  let qualificationReads = 0;
  let absenceProbes = 0;
  let snapshots = 0;
  const transaction = db.$transaction.bind(db);
  const observed = new Proxy(db, { get(target, key) {
    if (key !== '$transaction') return Reflect.get(target, key, target);
    return (action: any, options: any) => transaction(async tx => action(new Proxy(tx, { get(t, k) {
      if (k !== 'nodeRevision') return Reflect.get(t, k, t);
      return new Proxy(t.nodeRevision, { get(model, method) {
        if (!['findMany', 'findFirst', 'create'].includes(String(method))) return Reflect.get(model, method, model);
        return (args: any) => {
          if (method === 'findMany' && args.where?.approvedAt?.not === null) qualificationReads++;
          if (method === 'findFirst' && args.where?.approvalHash?.not === null) absenceProbes++;
          if (method === 'create') snapshots++;
          return (Reflect.get(model, method, model) as Function).call(model, args);
        };
      } });
    } })), options);
  } });
  await resolvers.Mutation.updateNode(null, { input: { ref: n.id, content: 'cap write' } }, { ...ctx(), db: observed });
  expect(snapshots).toBeGreaterThan(0); // interception reached the actual locked write
  expect(qualificationReads).toBe(0);
  expect(absenceProbes).toBe(1);
  const retained = await db.nodeRevision.findMany({ where: { nodeId: n.id } });
  expect(retained).toHaveLength(3);
  // The new snapshot plus the two newest old rows, exactly the ordinary cap.
  expect(retained.map(r => r.id)).toEqual(expect.arrayContaining(before.slice(0, 2).map(r => r.id)));
});


it.each([
  { legacy: false, clearLiveHash: false },
  { legacy: false, clearLiveHash: true },
  { legacy: true, clearLiveHash: true },
])('#2751 keeps newest covered history beyond the serving budget: %j', async ({ legacy, clearLiveHash }) => {
  const n = await node('historical-control');
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx());
  await edit(n.id, { tags: ['covered'] });
  await edit(n.id, { content: 'superseded approval' }); // snapshot 2 is covered, not a carrier
  if (legacy) await db.nodeRevision.updateMany({ where: { nodeId: n.id, revNo: 1 }, data: { memoryId: null } });
  if (clearLiveHash) await db.node.update({ where: { id: n.id }, data: { approvalHash: null } });
  await db.nodeRevision.createMany({ data: Array.from({ length: 105 }, (_, i) => ({
    id: generateId(), nodeId: n.id, memoryId, loc: n.loc, name: n.name,
    content: `unapproved ${i}`, tags: [], revNo: i + 10,
  })) });
  await db.node.update({ where: { id: n.id }, data: { revSeq: 120, contentRevSeq: 120 } });
  const live = await db.node.findUniqueOrThrow({ where: { id: n.id } });
  expect(live.contentRevSeq).toBeGreaterThan(live.approvedRevNo!);
  expect((await newestApprovedRevisionOf(db, n.id)).truncated).toBe(true);
  expect((await newestApprovedRevisionOf(db, n.id, 200)).found?.revNo).toBe(2);
  await db.memory.update({ where: { id: memoryId }, data: { maxRevCount: 1 } });
  await edit(n.id, { content: 'actual cap write' });
  expect(await db.nodeRevision.count({ where: { nodeId: n.id, revNo: 2 } })).toBe(1);
  expect((await newestApprovedRevisionOf(db, n.id)).found?.revNo).toBe(2);
});

it('#2751 a live hash without historical carriers still takes the qualification path', async () => {
  const n = await node('live-only');
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx());
  await db.nodeRevision.deleteMany({ where: { nodeId: n.id } });
  expect(await db.nodeRevision.count({ where: { nodeId: n.id } })).toBe(0);
  expect([...await revisionsExemptFromPruning(db, n.id, memoryId)]).toContain(1);
});

it('#2751 a foreign carrier cannot qualify current-memory text after movement', async () => {
  const n = await node('moved-control');
  await resolvers.Mutation.approveNode(null, { nodeRef: n.id }, ctx());
  await edit(n.id, { tags: ['covered'] });
  await edit(n.id, { content: 'unapproved' });
  const sourceMemory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
  const target = await resolvers.Mutation.createMemory(null, { orgRef: sourceMemory.organizationId!, name: 'target' }, ctx());
  await db.node.update({ where: { id: n.id }, data: { memoryId: target.id, approvalHash: null } });
  await db.nodeRevision.create({ data: { id: generateId(), nodeId: n.id, memoryId: target.id, loc: n.loc, name: n.name, content: 'approved text', tags: [], revNo: 10 } });
  expect((await newestApprovedRevisionOf(db, n.id)).found).toBeNull();
  expect([...await revisionsExemptFromPruning(db, n.id, target.id)]).not.toContain(10);
});
