/**
 * #6023 (the #5944 blind P3 on collision-test coverage): handle minting is pinned with a FORCED collision and a forced race,
 * not by luck. `randomInt` is scripted, so the first candidate IS a handle the user already holds open, and two openings
 * that both draw that same candidate at once still end with two distinct handles (the advisory lock serializes them).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';

const script = vi.hoisted(() => ({ queue: [] as number[], fallback: null as null | ((max: number) => number) }));
vi.mock('node:crypto', async (orig) => {
  const real = await orig<typeof import('node:crypto')>();
  return {
    ...real,
    randomInt: (...args: number[]) => {
      if (script.queue.length) return script.queue.shift()!;
      return (real.randomInt as (...a: number[]) => number)(...args);
    },
  };
});

const { mintSessionHandle } = await import('./sessionHandle.js');

let userId: string;
let appId: string;
/** A candidate is adjective index, noun index, then the number (10..99): this one is `amber-heron-10`. */
const AMBER_HERON_10 = [0, 0, 10];
const BRISK_HERON_10 = [1, 0, 10];

const open = (tx: typeof db, handle: string) =>
  tx.session.create({ data: { id: generateId(), userId, appId, type: 'DEVELOPER', handle } as never });

beforeEach(async () => {
  await cleanDb(db);
  script.queue.length = 0;
  const org = await db.organization.create({ data: { id: generateId(), name: 'sh-org', urn: `sh-${generateId().slice(-8)}.com` } });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } })).id;
  userId = (await db.user.create({ data: { id: generateId(), githubId: 60231, githubUsername: `sh-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
});

describe('mintSessionHandle: collisions are retried, never returned', () => {
  it('a first candidate that is one of the user\'s open handles is skipped for the next free one', async () => {
    await open(db, 'amber-heron-10');
    script.queue.push(...AMBER_HERON_10, ...BRISK_HERON_10);
    expect(await db.$transaction((tx) => mintSessionHandle(tx, userId))).toBe('brisk-heron-10');
  });

  it('an ended or deleted holder does not block the candidate; another user\'s open handle does not either', async () => {
    const ended = await open(db, 'amber-heron-10');
    await db.session.update({ where: { id: ended.id }, data: { endedAt: new Date() } });
    script.queue.push(...AMBER_HERON_10);
    expect(await db.$transaction((tx) => mintSessionHandle(tx, userId))).toBe('amber-heron-10');
    const otherUser = (await db.user.create({ data: { id: generateId(), githubId: 60232, githubUsername: `sh2-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
    await db.session.create({ data: { id: generateId(), userId: otherUser, appId, type: 'DEVELOPER', handle: 'brisk-heron-10' } as never });
    script.queue.push(...BRISK_HERON_10);
    expect(await db.$transaction((tx) => mintSessionHandle(tx, userId))).toBe('brisk-heron-10');
  });

  it('refuses loudly when every attempt collides', async () => {
    await open(db, 'amber-heron-10');
    for (let i = 0; i < 25; i += 1) script.queue.push(...AMBER_HERON_10);
    await expect(db.$transaction((tx) => mintSessionHandle(tx, userId))).rejects.toThrow('could not mint a free session handle');
  });

  it('two openings that draw the same candidate at once end with two distinct handles', async () => {
    // both start from amber-heron-10; the lock lets one take it, and the other must see it and draw again
    script.queue.push(...AMBER_HERON_10, ...AMBER_HERON_10, ...BRISK_HERON_10);
    const opening = () => db.$transaction(async (tx) => {
      const handle = await mintSessionHandle(tx, userId);
      await open(tx as never, handle);
      return handle;
    });
    const handles = await Promise.all([opening(), opening()]);
    expect(new Set(handles).size).toBe(2);
    expect(handles.sort()).toEqual(['amber-heron-10', 'brisk-heron-10']);
    expect(await db.session.count({ where: { userId, endedAt: null } })).toBe(2);
  });
});
