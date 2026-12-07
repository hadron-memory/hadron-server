/**
 * #6153: `core`'s three guard moments with the fillers a server has (`src/composition/hooks.ts`).
 *
 * Holds what the moments' contract states (`src/modules/core/needs.ts`) and callers rest on: which module fills
 * which moment and in what order, the locks a filler takes and their strength, that a read-only plan takes none,
 * that `core` raises what a filler answers and marks a refused memory removal, and that a server with no filler
 * (no module above `core`) asks nothing and locks nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { Prisma } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, seedRootNode } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { provideCoreNeeds } from '../hooks.js';
import {
  assertMemoriesMayBeRemoved, assertMemoryMayBeRemoved, assertNodeMarksMayChange, assertNodesMayLeaveMemory,
  isMemoryRemovalRefusal, lockProtectedNodeMarks, lockProtectedNodesIn, preflightMemoryMayBeRemoved,
} from '../../modules/core/lib/guardMoments.js';

let memory: { id: string };
let spec: { id: string; loc: string };
let note: { id: string };

const node = (loc: string, extra: Record<string, unknown> = {}) => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: loc, content: `Body of ${loc}.`, nodeType: 'info', ...extra } as never,
});

/** Whether another connection is refused `strength` on the row right now, so a lock that conflicts with it is held. */
async function refused(table: 'nodes' | 'memories', id: string, strength: string): Promise<boolean> {
  try {
    await db.$queryRaw(Prisma.sql`SELECT id FROM ${Prisma.raw(table)} WHERE id = ${id} FOR ${Prisma.raw(strength)} NOWAIT`);
    return false;
  } catch (e) {
    if ((e as { meta?: { code?: string } }).meta?.code === '55P03') return true;
    throw e;
  }
}

/** The row locks another connection meets, as the strongest request it is still granted would show them. */
const locksOn = async (nodeId: string) => ({
  // FOR NO KEY UPDATE held: KEY SHARE is granted (FOR UPDATE would refuse it), SHARE is refused.
  nodeKeyShareRefused: await refused('nodes', nodeId, 'KEY SHARE'),
  nodeShareRefused: await refused('nodes', nodeId, 'SHARE'),
  // FOR SHARE held: SHARE is granted (an update lock would refuse it), NO KEY UPDATE is refused.
  memoryShareRefused: await refused('memories', memory.id, 'SHARE'),
  memoryNoKeyUpdateRefused: await refused('memories', memory.id, 'NO KEY UPDATE'),
});

// The rule is per node (#6210): the answer is read from the node row under its own lock, and no memory lock is taken.
const NODE_ROW_ONLY = {
  nodeKeyShareRefused: false, nodeShareRefused: true, memoryShareRefused: false, memoryNoKeyUpdateRefused: false,
};
const NOTHING_LOCKED = {
  nodeKeyShareRefused: false, nodeShareRefused: false, memoryShareRefused: false, memoryNoKeyUpdateRefused: false,
};

const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions.code) : `threw ${(e as Error).message}`;
  }
};

/** Run `fn` in the removal's transaction, with the memory row held FOR UPDATE as the third moment requires. */
const removing = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => db.$transaction(async (tx) => {
  await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memory.id} FOR UPDATE`;
  return fn(tx);
});

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Guard Org', urn: 'guard6153.example' } });
  const admin = await db.user.create({ data: { githubId: 615301, githubUsername: 'guard-admin', handle: 'guard-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const ctx: Context = { db, userId: admin.id, roles: [] };
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs' }, ctx);
  await seedRootNode(db, memory.id, 'specs');
  // A spec minted now: it carries its own mint record, so permanence holds it.
  spec = await node('pas:010', { role: 'spec', tags: ['spec'], mintedAt: new Date(), mintedByInfo: 'test' });
  note = await node('notes:one');
});

describe('who fills the three moments', () => {
  const FILLERS = {
    beforeNodesLeaveMemory: ['specs'],
    beforeNodeMarksChange: ['specs'],
    beforeMemoryRemoved: ['platform', 'specs'],
  };

  it('the composition fills them itself: specs all three, and platform answers a memory removal first', () => {
    // The test setup (`registerHooks.ts`) fills the register before the composition loads, and a name provided
    // again keeps its place. So the order is read from an emptied register, which only the composition then fills.
    const restore = coreNeeds.clearForTests();
    try {
      expect(coreNeeds.providers()).toEqual({ beforeNodesLeaveMemory: [], beforeNodeMarksChange: [], beforeMemoryRemoved: [] });
      provideCoreNeeds();
      expect(coreNeeds.providers()).toEqual(FILLERS);
    } finally {
      restore();
    }
  });

  it('the test setup fills them under the same names in the same order', () => {
    expect(coreNeeds.providers()).toEqual(FILLERS);
  });
});

describe('before nodes leave a memory', () => {
  it('the refusing form raises the filler\'s refusal, naming the operation and the protected node', async () => {
    const attempt = db.$transaction((tx) => assertNodesMayLeaveMemory(tx, memory.id, [spec.id, note.id], 'delete'));
    await expect(attempt).rejects.toMatchObject({
      message: expect.stringContaining('Refused to delete: "pas:010"'),
      extensions: { code: 'SPEC_MINTED_PERMANENT', locs: ['pas:010'], op: 'delete' },
    });
    await expect(db.$transaction((tx) => assertNodesMayLeaveMemory(tx, memory.id, [note.id], 'delete'))).resolves.toBeUndefined();
  });

  it('the returning form answers the protected nodes, holding the node row FOR NO KEY UPDATE and no lock on the memory', async () => {
    const seen = await db.$transaction(async (tx) => {
      const held = await lockProtectedNodesIn(tx, memory.id, [spec.id, note.id]);
      return { held, locks: await locksOn(spec.id) };
    });
    expect(seen.held).toEqual([{ id: spec.id, loc: 'pas:010' }]);
    expect(seen.locks).toEqual(NODE_ROW_ONLY);
    expect(await locksOn(spec.id)).toEqual(NOTHING_LOCKED);
  });

  it('a read-only plan gets the same answer and takes no lock', async () => {
    const seen = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const held = await lockProtectedNodesIn(tx, memory.id, [spec.id], { readOnly: true });
      const refusal = await codeOf(assertNodesMayLeaveMemory(tx, memory.id, [spec.id], 'move out of its corpus', { readOnly: true }));
      return { held, refusal, locks: await locksOn(spec.id) };
    });
    expect(seen.held).toEqual([{ id: spec.id, loc: 'pas:010' }]);
    expect(seen.refusal).toBe('SPEC_MINTED_PERMANENT');
    expect(seen.locks).toEqual(NOTHING_LOCKED);
  });
});

describe('before a node\'s tags or role change', () => {
  const unmark = () => [{ id: spec.id, tags: [] as string[], role: null }];

  it('the refusing form raises the filler\'s refusal for a write that would unmark a protected spec', async () => {
    const attempt = db.$transaction((tx) => assertNodeMarksMayChange(tx, memory.id, unmark(), 'update'));
    await expect(attempt).rejects.toMatchObject({
      message: expect.stringContaining('Removing the spec marker'),
      extensions: { code: 'SPEC_MINTED_PERMANENT', locs: ['pas:010'], op: 'update' },
    });
    // Swapping the tag for a spec role keeps a marker, and a change of another field touches none.
    await expect(db.$transaction((tx) => assertNodeMarksMayChange(tx, memory.id, [{ id: spec.id, tags: [], role: 'spec.rule' }], 'update')))
      .resolves.toBeUndefined();
    await expect(db.$transaction((tx) => assertNodeMarksMayChange(tx, memory.id, [{ id: spec.id }], 'update'))).resolves.toBeUndefined();
  });

  it('the returning form answers the protected nodes under the same node-row lock', async () => {
    const seen = await db.$transaction(async (tx) => {
      const held = await lockProtectedNodeMarks(tx, memory.id, unmark());
      return { held, locks: await locksOn(spec.id) };
    });
    expect(seen.held).toEqual([{ id: spec.id, loc: 'pas:010' }]);
    expect(seen.locks).toEqual(NODE_ROW_ONLY);
  });
});

describe('before a memory is removed', () => {
  const remove = (tx: Prisma.TransactionClient) =>
    assertMemoryMayBeRemoved(tx, memory.id, 'delete the corpus', { includeTombstones: false });
  const caught = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e; } };

  it('platform\'s question refusal comes before specs\' minted-corpus one, and each is marked as a refusal of the moment', async () => {
    const log = await node('questions', { role: 'question.log' });
    const question = await caught(removing(remove));
    expect(question).toMatchObject({ extensions: { code: 'QUESTION_CONTAINED' } });
    expect(isMemoryRemovalRefusal(question)).toBe(true);

    await db.node.delete({ where: { id: log.id } });
    const minted = await caught(removing(remove));
    expect(minted).toMatchObject({ extensions: { code: 'SPEC_MINTED_PERMANENT', locs: ['pas:010'], op: 'delete the corpus' } });
    expect(isMemoryRemovalRefusal(minted)).toBe(true);

    // An error of the same shape that no filler answered is not a refusal of the moment.
    expect(isMemoryRemovalRefusal(new GraphQLError('x', { extensions: { code: 'SPEC_MINTED_PERMANENT' } }))).toBe(false);
  });

  it('a memory nothing holds may be removed', async () => {
    await db.node.delete({ where: { id: spec.id } });
    await expect(removing(remove)).resolves.toBeUndefined();
  });

  it('the unlocked preflight asks specs only and runs on a plain client', async () => {
    await node('questions', { role: 'question.log' });
    const preflight = await caught(preflightMemoryMayBeRemoved(db, memory.id, 'merge out of its corpus', { includeTombstones: false }));
    expect(preflight).toMatchObject({ extensions: { code: 'SPEC_MINTED_PERMANENT', op: 'merge out of its corpus' } });
    expect(isMemoryRemovalRefusal(preflight)).toBe(true);
  });

  it('the cascade form locks each memory row itself and passes the caller\'s remedy on', async () => {
    const attempt = db.$transaction((tx) => assertMemoriesMayBeRemoved(tx, [memory.id, memory.id], 'reclaim the App URN over', 'Keep the App.'));
    await expect(attempt).rejects.toMatchObject({
      message: expect.stringMatching(/^Refused to reclaim the App URN over: .* Keep the App\.$/),
      extensions: { code: 'SPEC_MINTED_PERMANENT' },
    });
  });

  it('the cascade form holds each memory row FOR UPDATE to the end of the transaction', async () => {
    const free = await db.memory.create({ data: { id: generateId(), organizationId: (await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).organizationId, urn: 'guard6153.example:free', name: 'free', class: 'knowledge' } as never });
    await db.$transaction(async (tx) => {
      await assertMemoriesMayBeRemoved(tx, [free.id], 'reclaim the App URN over');
      // FOR UPDATE refuses even KEY SHARE, the lock a node insert takes on its memory.
      expect(await refused('memories', free.id, 'KEY SHARE')).toBe(true);
    });
    expect(await refused('memories', free.id, 'KEY SHARE')).toBe(false);
  });
});

describe('a server with no module above core', () => {
  let restore: () => void;
  beforeEach(() => { restore = coreNeeds.clearForTests(); });
  afterEach(() => restore());

  it('asks nothing and locks nothing at any of the three moments', async () => {
    const seen = await db.$transaction(async (tx) => {
      await assertNodesMayLeaveMemory(tx, memory.id, [spec.id], 'delete');
      await assertNodeMarksMayChange(tx, memory.id, [{ id: spec.id, tags: [], role: null }], 'update');
      return {
        leaving: await lockProtectedNodesIn(tx, memory.id, [spec.id]),
        marks: await lockProtectedNodeMarks(tx, memory.id, [{ id: spec.id, tags: [], role: null }]),
        locks: await locksOn(spec.id),
      };
    });
    expect(seen).toEqual({ leaving: [], marks: [], locks: NOTHING_LOCKED });
    await node('questions', { role: 'question.log' });
    await expect(removing((tx) => assertMemoryMayBeRemoved(tx, memory.id, 'delete the corpus', { includeTombstones: true })))
      .resolves.toBeUndefined();
    await expect(preflightMemoryMayBeRemoved(db, memory.id, 'merge out of its corpus', { includeTombstones: false })).resolves.toBeUndefined();
  });

  it('fillers run in the order they were provided, and the first that protects ends a refusing run', async () => {
    const calls: string[] = [];
    const answering = (name: string, locs: string[]) => async () => {
      calls.push(name);
      return { nodes: locs.map((loc) => ({ id: loc, loc })), refusal: (op: string) => new Error(`${name} refuses to ${op}`) };
    };
    coreNeeds.provide('beforeNodesLeaveMemory', 'first', answering('first', []));
    coreNeeds.provide('beforeNodesLeaveMemory', 'second', answering('second', ['b', 'a']));
    coreNeeds.provide('beforeNodesLeaveMemory', 'third', answering('third', ['a', 'c']));

    await expect(db.$transaction((tx) => assertNodesMayLeaveMemory(tx, memory.id, [note.id], 'delete'))).rejects.toThrow('second refuses to delete');
    expect(calls).toEqual(['first', 'second']);

    calls.length = 0;
    const held = await db.$transaction((tx) => lockProtectedNodesIn(tx, memory.id, [note.id]));
    expect(calls).toEqual(['first', 'second', 'third']);
    expect(held.map((n) => n.loc)).toEqual(['b', 'a', 'c']);
  });

  it('a filler that throws fails the caller with its own error, unmarked, and no later filler runs', async () => {
    const later = vi.fn(async () => null);
    const fault = new Error('the filler broke');
    coreNeeds.provide('beforeMemoryRemoved', 'first', async () => { throw fault; });
    coreNeeds.provide('beforeMemoryRemoved', 'second', later);
    const thrown = await removing((tx) => assertMemoryMayBeRemoved(tx, memory.id, 'delete the corpus', { includeTombstones: false }))
      .catch((e: unknown) => e);
    expect(thrown).toBe(fault);
    expect(isMemoryRemovalRefusal(thrown)).toBe(false);
    expect(later).not.toHaveBeenCalled();
  });
});
