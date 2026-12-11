/**
 * #6153: `core`'s effect slot `nodesMoved` (`src/modules/core/needs.ts`), announced by `core/lib/nodesMoved.ts`.
 *
 * Before the slot, `moveNode` called the Git mirror of `tools/gh` directly after its commit. Now it announces the move,
 * and `tools/gh` fills the slot with the same mirror (`tools/gh/integrations/github/nodesMovedFiller.ts`). This file
 * holds what the slot's contract states:
 *
 * - the composition fills it with `tools/gh`'s filler, which mirrors (and never rejects: a memory with no repository is
 *   no failure);
 * - the reader calls every filler in order, synchronously, with the client and the move unchanged, drops its promise
 *   (a filler that never settles does not hold the move) and adds no error handling;
 * - `moveNode` announces once, after the commit, on the request's outer client, AFTER the move's `nodesUsed` write;
 *   a plan announces nothing;
 * - the slot is an effect: with nothing filling it the move still answers.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { assertRequiredNeedsFilled } from '../../shared/lib/needs.js';
import { coreNeeds, type NodesMoved } from '../../modules/core/needs.js';
import { platformAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { announceNodesMoved } from '../../modules/core/lib/nodesMoved.js';
import { mirrorMovedNodes } from '../../tools/gh/integrations/github/nodesMovedFiller.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideCoreNeeds } from '../hooks.js';

let memA: { id: string; urn: string };
let memB: { id: string; urn: string };
let user: { id: string };
let restore: (() => void) | null = null;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const as = (): Context => ({ db, userId: user.id, clientId: 'github:nm-user', roles: ['CONTRIBUTOR'] }) as Context;
const seed = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info' } });

type MoveFiller = (db: unknown, move: NodesMoved) => Promise<void>;

/** Replace the two effect slots of a node door with the given fillers (keeping every required slot as the setup filled it). */
function fill(opts: { moved?: Array<[string, MoveFiller]>; used?: Array<[string, () => void]> }): void {
  const removal = coreNeeds.use('beforeMemoryRemoved');
  const reconfigured = coreNeeds.use('beforeMemoryReconfigured');
  const families = coreNeeds.use('ownedNodeFamilies');
  restore = coreNeeds.clearForTests();
  coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
  coreNeeds.provide('beforeMemoryRemoved', 'platform', removal);
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', reconfigured);
  coreNeeds.provide('ownedNodeFamilies', 'platform', families);
  for (const [name, fn] of opts.used ?? []) coreNeeds.provide('nodesUsed', name, fn);
  for (const [name, fn] of opts.moved ?? []) coreNeeds.provide('nodesMoved', name, fn);
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'nm-org', urn: `nm-org-${generateId().slice(-8).toLowerCase()}` } });
  const mk = (name: string) => db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge', visibility: 'ORGANIZATION' } });
  memA = await mk('a');
  memB = await mk('b');
  user = await db.user.create({ data: { id: generateId(), githubId: 615362, githubUsername: 'nm-user', roles: ['CONTRIBUTOR'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
});

afterEach(() => { restore?.(); restore = null; });

describe('who fills it', () => {
  it("the composition fills it with tools/gh's mirror of a committed move", () => {
    expect(coreNeeds.providers().nodesMoved).toEqual(['tools/gh']);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    expect(coreNeeds.providers().nodesMoved).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.each('nodesMoved')).toEqual([mirrorMovedNodes]);
  });

  it('the filler never rejects: a move between memories with no repository resolves', async () => {
    const node = await seed(memA.id, 'p');
    await expect(mirrorMovedNodes(db, { fromMemoryId: memA.id, toMemoryId: memB.id, moved: [{ id: node.id, previousLoc: 'p', loc: 'p' }], clientId: null }))
      .resolves.toBeUndefined();
  });

  it('is an effect: an empty slot is not a required one', () => {
    fill({});
    expect(coreNeeds.each('nodesMoved')).toEqual([]);
    expect(() => assertRequiredNeedsFilled()).not.toThrow();
  });
});

describe('the reader', () => {
  const move: NodesMoved = { fromMemoryId: 'm1', toMemoryId: 'm2', moved: [{ id: 'n1', previousLoc: 'a', loc: 'b' }], clientId: null };

  it('calls every filler in order, synchronously, with the client and the move unchanged, and drops the promise', () => {
    const calls: Array<[string, unknown, NodesMoved]> = [];
    fill({ moved: [
      ['first', (d, m) => { calls.push(['first', d, m]); return new Promise<void>(() => {}); }],
      ['second', (d, m) => { calls.push(['second', d, m]); return Promise.resolve(); }],
    ] });
    const fakeDb = {} as never;
    expect(announceNodesMoved(fakeDb, move)).toBeUndefined();
    expect(calls.map(([name]) => name)).toEqual(['first', 'second']);
    expect(calls.every(([, d, m]) => d === fakeDb && m === move)).toBe(true);
  });

  it('adds no error handling: a filler that throws reaches the caller, as the direct call did', () => {
    fill({ moved: [['thrower', () => { throw new Error('filler threw'); }]] });
    expect(() => announceNodesMoved({} as never, move)).toThrow('filler threw');
  });
});

describe('at moveNode', () => {
  it('announces once, after the commit, on the request client, after the move’s use, and does not wait for it', async () => {
    const order: string[] = [];
    const seen: Array<{ db: unknown; move: NodesMoved; memoryAtCall: Promise<string> }> = [];
    fill({
      used: [['used', () => { order.push('used'); }]],
      moved: [['moved', (d, m) => {
        order.push('moved');
        seen.push({ db: d, move: m, memoryAtCall: db.node.findUniqueOrThrow({ where: { id: m.moved[0]!.id } }).then((n) => n.memoryId) });
        return new Promise<void>(() => {});
      }]],
    });
    const parent = await seed(memA.id, 'p');
    const child = await seed(memA.id, 'p:c');

    const moved = await M.moveNode(null, { sourceRef: parent.id, targetUrn: `hrn:node:${memB.urn}:q` }, as());

    expect(moved.loc).toBe('q');
    expect(order).toEqual(['used', 'moved']);
    expect(seen).toHaveLength(1);
    expect(seen[0].db).toBe(db);
    expect({ ...seen[0].move, moved: [...seen[0].move.moved].sort((x, y) => x.previousLoc.localeCompare(y.previousLoc)) }).toEqual({
      fromMemoryId: memA.id, toMemoryId: memB.id, clientId: 'github:nm-user',
      moved: [{ id: parent.id, previousLoc: 'p', loc: 'q' }, { id: child.id, previousLoc: 'p:c', loc: 'q:c' }],
    });
    expect(await seen[0].memoryAtCall).toBe(memB.id);
  });

  it('a plan announces nothing', async () => {
    const seen: NodesMoved[] = [];
    fill({ moved: [['moved', async (_d, m) => { seen.push(m); }]] });
    const node = await seed(memA.id, 'p');
    await M.planNodeMove(null, { sourceRef: node.id, targetUrn: `hrn:node:${memB.urn}:q` }, as());
    expect(seen).toEqual([]);
  });

  it('with nothing filling it, the move still answers', async () => {
    fill({});
    const node = await seed(memA.id, 'p');
    expect((await M.moveNode(null, { sourceRef: node.id, targetUrn: `hrn:node:${memB.urn}:q` }, as())).loc).toBe('q');
  });
});
