/**
 * #6153: `core`'s effect slot `nodesUsed` (`src/modules/core/needs.ts`), announced by `core/lib/nodeUse.ts`.
 *
 * Before the slot, `core`'s node doors called the usage recorder of `analytics` directly. Now they announce the use, and
 * `analytics` fills the slot with the same function. This file holds what the slot's contract states:
 *
 * - the composition fills it with `analytics`'s `recordNodeUsage` itself, and the test setup with the same function;
 * - the reader calls every filler in the order provided, synchronously, with the door's client, the use, the nodes as
 *   a list and the caller unchanged; one node becomes a list of one, and no node announces nothing; it adds no error
 *   handling (a filler that throws reaches the caller, as a direct call did) and waits for nothing;
 * - the doors announce on the request's OUTER client, never a transaction client, after the work;
 * - the slot is an effect: with nothing filling it every door still answers, and nothing is recorded.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { assertRequiredNeedsFilled, NeedsNotComposedError, uncomposeNeedsForTests } from '../../shared/lib/needs.js';
import { coreNeeds, type NodeRef, type NodeUse, type NodeUser } from '../../modules/core/needs.js';
import { platformAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { nodesUsed } from '../../modules/core/lib/nodeUse.js';
import { drainNodeUsage, recordNodeUsage } from '../../modules/analytics/lib/usageRecorder.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideCoreNeeds } from '../hooks.js';

type Call = { db: unknown; use: NodeUse; nodes: readonly NodeRef[]; user: NodeUser };

let mem: { id: string; urn: string };
let user: { id: string };
let restore: (() => void) | null = null;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const as = (): Context => ({ db, userId: user.id, clientId: 'github:nu-user', roles: ['CONTRIBUTOR'] }) as Context;
const nodeAt = (loc: string) => db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc, memoryId: mem.id } } });
const seed = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: mem.id, loc, name: loc, nodeType: 'info', content: `body of ${loc}` } });

/** Replace the slot's fillers with `fillers` (keeping every other slot as the setup filled it). */
function fillNodesUsed(...fillers: Array<[string, (db: unknown, use: NodeUse, nodes: readonly NodeRef[], user: NodeUser) => void]>): void {
  const removal = coreNeeds.use('beforeMemoryRemoved');
  const reconfigured = coreNeeds.use('beforeMemoryReconfigured');
  const families = coreNeeds.use('ownedNodeFamilies');
  restore = coreNeeds.clearForTests();
  coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
  coreNeeds.provide('beforeMemoryRemoved', 'platform', removal);
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', reconfigured);
  coreNeeds.provide('ownedNodeFamilies', 'platform', families);
  for (const [name, fn] of fillers) coreNeeds.provide('nodesUsed', name, fn);
}

/** A filler that records each call. */
function recorder(into: Call[]): (db: unknown, use: NodeUse, nodes: readonly NodeRef[], user: NodeUser) => void {
  return (callDb, use, nodes, callUser) => { into.push({ db: callDb, use, nodes, user: callUser }); };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'nu-org', urn: `nu-org-${generateId().slice(-8).toLowerCase()}` } });
  mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:mem`, name: 'mem', class: 'knowledge', visibility: 'ORGANIZATION' } });
  user = await db.user.create({ data: { id: generateId(), githubId: 615361, githubUsername: 'nu-user', roles: ['CONTRIBUTOR'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
});

afterEach(() => { restore?.(); restore = null; });

describe('who fills it', () => {
  it("the composition fills it with analytics's own recordNodeUsage, and the test setup names the same module", () => {
    expect(coreNeeds.providers().nodesUsed).toEqual(['analytics']);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    expect(coreNeeds.providers().nodesUsed).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.each('nodesUsed')).toEqual([recordNodeUsage]);
  });

  it('is an effect: an empty slot is not a required one, so a composition without analytics starts', () => {
    fillNodesUsed();
    expect(coreNeeds.each('nodesUsed')).toEqual([]);
    expect(() => assertRequiredNeedsFilled()).not.toThrow();
  });
});

describe('the reader', () => {
  const ref = { id: 'n1', loc: 'a', memoryId: 'm1' };

  it('calls every filler in the order provided, synchronously, with the client, the use, the nodes and the caller unchanged', () => {
    const calls: string[] = [];
    const seen: Call[] = [];
    fillNodesUsed(['first', (...a) => { calls.push('first'); recorder(seen)(...a); }], ['second', () => { calls.push('second'); }]);
    const caller = { userId: 'u1', impersonation: undefined } as NodeUser;
    const fakeDb = {} as never;
    const list = [ref, { id: 'n2', loc: 'b', memoryId: 'm1' }];

    expect(nodesUsed(fakeDb, 'read', list, caller)).toBeUndefined();
    expect(calls).toEqual(['first', 'second']);
    expect(seen).toEqual([{ db: fakeDb, use: 'read', nodes: list, user: caller }]);
    expect(seen[0].nodes).toBe(list);
    expect(seen[0].user).toBe(caller);
  });

  it('passes one node as a list of one, and announces nothing for no node', () => {
    const seen: Call[] = [];
    fillNodesUsed(['recorder', recorder(seen)]);
    nodesUsed({} as never, 'write', ref, {});
    nodesUsed({} as never, 'write', null, {});
    nodesUsed({} as never, 'write', undefined, {});
    expect(seen.map((c) => c.nodes)).toEqual([[ref]]);
    nodesUsed({} as never, 'write', [], {});
    expect(seen.map((c) => c.nodes)).toEqual([[ref], []]);
  });

  // #6153 follow-up (P3 #8 on #6333): the doors called `recordNodeRead` / `recordNodeWrite` (no node: nothing) before the
  // slot; through the slot they reach `recordNodeUsage` directly, and the reader passes an empty list on. Parity: with
  // the composed filler, no node and an empty list write no row, and one node writes one, as the wrappers did.
  it("with the composed filler, no node and an empty list write no usage row; one node writes one (the wrappers' parity)", async () => {
    const node = await seed('parity');
    const ref = { id: node.id, loc: node.loc, memoryId: mem.id };
    const principal = { userId: user.id } as NodeUser;
    // Every call goes through a client that counts each touch of the usage table's delegate, and the rows are counted
    // over the WHOLE table (cleanDb emptied it), not one memory's: a row written for a call that names no node would
    // carry no memory to filter by.
    let asked = 0;
    const counting = new Proxy(db, { get: (t, k) => (k === 'usageEvent' ? (asked++, (t as any)[k]) : (t as any)[k]) });
    nodesUsed(counting as never, 'read', null, principal);
    nodesUsed(counting as never, 'read', undefined, principal);
    nodesUsed(counting as never, 'read', [], principal);
    nodesUsed(counting as never, 'write', [], principal);
    await drainNodeUsage(counting);
    expect(asked).toBe(0);
    expect(await db.usageEvent.count()).toBe(0);
    // The control, through the same client and the same drain: one node touches the table and leaves exactly one row,
    // so the zeros above are not a drain that ran before anything was enqueued.
    nodesUsed(counting as never, 'read', ref, principal);
    await drainNodeUsage(counting);
    expect(asked).toBeGreaterThan(0);
    expect(await db.usageEvent.findMany({ select: { type: true, nodeId: true, memoryId: true } })).toEqual([{ type: 'read', nodeId: node.id, memoryId: mem.id }]);
  });

  it('adds no error handling: a filler that throws reaches the caller, as the direct call did', () => {
    fillNodesUsed(['thrower', () => { throw new Error('filler threw'); }]);
    expect(() => nodesUsed({} as never, 'read', ref, {})).toThrow('filler threw');
  });

  it('is read only in a process that loaded the composition', () => {
    const recompose = uncomposeNeedsForTests();
    try {
      expect(() => nodesUsed({} as never, 'read', ref, {})).toThrow(NeedsNotComposedError);
    } finally {
      recompose();
    }
  });
});

describe('at the doors', () => {
  it('every door announces on the request client, never a transaction client, after the work', async () => {
    const seen: Call[] = [];
    fillNodesUsed(['recorder', recorder(seen)]);
    const ctx = as();
    await seed('a');
    await seed('b');
    const a = await nodeAt('a');
    const b = await nodeAt('b');

    await Q.node(null, { ref: 'a' }, ctx);
    await M.createNode(null, { input: { memoryRef: mem.id, loc: 'c', name: 'c', nodeType: 'info' } }, ctx);
    await M.cloneNode(null, { sourceRef: a.id, targetUrn: `hrn:node:${mem.urn}:a-copy` }, ctx);
    const edge = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'rel' }, ctx);
    await M.updateEdge(null, { edgeRef: edge.id, description: 'x' }, ctx);
    await M.deleteEdge(null, { edgeRef: edge.id }, ctx);
    await M.mergeNodes(null, { input: { source: b.id, target: a.id } }, ctx);
    await M.moveNode(null, { sourceRef: a.id, targetUrn: `hrn:node:${mem.urn}:moved` }, ctx);
    await M.deleteNode(null, { nodeRef: a.id }, ctx);

    expect(seen.map((c) => [c.use, c.nodes.map((n) => n.loc)])).toEqual([
      ['read', ['a']],
      ['write', ['c']],
      ['read', ['a']], ['write', ['a-copy']],
      ['write', ['a']], ['write', ['a']], ['write', ['a']],
      ['write', ['a']], ['read', ['b']],
      ['write', ['moved']],
      ['write', ['moved']],
    ]);
    // The client is the request's own everywhere. The caller is the request context, or (for the copy a clone writes
    // through the shared write core) the context of the clone's transaction, which carries the same caller.
    expect(seen.map((c) => [c.db === db, c.user.userId])).toEqual(seen.map(() => [true, user.id]));
  });

  it('with nothing filling it, every door still answers and nothing is recorded', async () => {
    fillNodesUsed();
    const ctx = as();
    await seed('a');
    const a = await nodeAt('a');

    expect((await Q.node(null, { ref: 'a' }, ctx)).id).toBe(a.id);
    expect((await M.createNode(null, { input: { memoryRef: mem.id, loc: 'c', name: 'c', nodeType: 'info' } }, ctx)).loc).toBe('c');
    expect((await M.moveNode(null, { sourceRef: a.id, targetUrn: `hrn:node:${mem.urn}:moved` }, ctx)).loc).toBe('moved');

    await new Promise((r) => setTimeout(r, 150));
    expect(await db.usageEvent.count()).toBe(0);
  });

  it("with the composition's filler, a door's use is recorded", async () => {
    const ctx = as();
    await seed('a');
    await Q.node(null, { ref: 'a' }, ctx);
    await expect.poll(() => db.usageEvent.count({ where: { type: 'read', userId: user.id, nodeLoc: 'a' } })).toBe(1);
  });
});
