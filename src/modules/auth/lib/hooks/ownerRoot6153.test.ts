/**
 * #6153 (Q4, Holger 2026-12-04): the two in-transaction hooks `auth` declares for a change of an owner's root name.
 * No database: the hook only passes the caller's transaction client to its handlers.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import {
  clearOwnerRootHandlers,
  OwnerRootHookUnregisteredError,
  ownerRootHandlerNames,
  registerOwnerRootRenamedHandler,
  registerUsersMergedHandler,
  runOwnerRootRenamed,
  runUsersMerged,
  type OwnerRootRenamed,
  type UsersMerged,
} from './ownerRoot.js';

const tx = { marker: 'the caller transaction' } as unknown as Prisma.TransactionClient;
const renamed: OwnerRootRenamed = { owner: { kind: 'user', id: 'u1' }, oldRoot: 'old', newRoot: 'new' };
const merged: UsersMerged = { sourceUserId: 's', targetUserId: 't', targetHandle: 'target', sourceHandle: 'source' };

beforeEach(() => clearOwnerRootHandlers());

describe('with no handler registered', () => {
  it('a rename is refused, never run as a no-op', async () => {
    await expect(runOwnerRootRenamed(tx, renamed)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
  });
  it('a merge is refused, never run as a no-op', async () => {
    await expect(runUsersMerged(tx, merged)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
  });
  it('a handler of the other hook does not satisfy this one', async () => {
    registerUsersMergedHandler('platform', async () => {});
    await expect(runOwnerRootRenamed(tx, renamed)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
    clearOwnerRootHandlers();
    registerOwnerRootRenamedHandler('platform', async () => {});
    await expect(runUsersMerged(tx, merged)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
  });
});

describe('handlers', () => {
  it('each gets the caller transaction client and the fact, in the order they were registered', async () => {
    const calls: Array<[string, unknown, unknown]> = [];
    registerOwnerRootRenamedHandler('first', async (t, f) => { calls.push(['first', t, f]); });
    registerOwnerRootRenamedHandler('second', async (t, f) => { calls.push(['second', t, f]); });
    await runOwnerRootRenamed(tx, renamed);
    expect(calls).toEqual([['first', tx, renamed], ['second', tx, renamed]]);
  });

  it('run one after another: the second starts only when the first has finished', async () => {
    const order: string[] = [];
    registerUsersMergedHandler('first', async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('first done');
    });
    registerUsersMergedHandler('second', async () => { order.push('second start'); });
    await runUsersMerged(tx, merged);
    expect(order).toEqual(['first done', 'second start']);
  });

  it('one that throws fails the run with its own error, and no later handler runs', async () => {
    const boom = new Error('cascade refused');
    let later = false;
    registerOwnerRootRenamedHandler('first', async () => { throw boom; });
    registerOwnerRootRenamedHandler('second', async () => { later = true; });
    await expect(runOwnerRootRenamed(tx, renamed)).rejects.toBe(boom);
    expect(later).toBe(false);
  });

  it('registering a name again replaces its handler and keeps its place', async () => {
    const calls: string[] = [];
    registerOwnerRootRenamedHandler('first', async () => { calls.push('first, old'); });
    registerOwnerRootRenamedHandler('second', async () => { calls.push('second'); });
    registerOwnerRootRenamedHandler('first', async () => { calls.push('first, new'); });
    await runOwnerRootRenamed(tx, renamed);
    expect(calls).toEqual(['first, new', 'second']);
  });

  it('are listed by name, per hook', () => {
    registerOwnerRootRenamedHandler('platform', async () => {});
    registerUsersMergedHandler('platform', async () => {});
    registerUsersMergedHandler('other', async () => {});
    expect(ownerRootHandlerNames()).toEqual({ ownerRootRenamed: ['platform'], usersMerged: ['platform', 'other'] });
  });
});
