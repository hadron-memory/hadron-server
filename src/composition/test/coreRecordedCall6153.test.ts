/**
 * #6153: `core`'s slot `recordedCall` (`src/modules/core/needs.ts`), asked by `core/lib/keyCallUse.ts`.
 *
 * Before the slot, `recordedKeyRead` and the signing doors called `team`'s `recordedKeyCall` directly. Now they hand the
 * call to `core`'s slot, and `team` fills it with the same `recordedKeyCall`. The slot WRAPS a call, so this file holds:
 *
 * - the composition fills it with `team`'s `recordedKeyCall` itself; with nothing filling it the stated default runs
 *   the call once and answers (or throws) exactly what it does, recording nothing;
 * - the reader hands the filler the client, the key, the use, the call and the counter unchanged, and answers the
 *   filler's own promise (no wait, no handling of its own);
 * - with `team`'s filler the call runs once and its answer and its error come back unchanged (the recorded use itself
 *   is pinned by `team`'s own tests, `resolvers.hostKeyUseInventory5815/5816/5817`, `resolvers.hostKeyUseCounts5988`);
 * - the doors hand it only a call an App key makes alone, as `read` (`recordedKeyRead`) or `signing` (a signing write).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { coreNeeds, type KeyCallUse } from '../../modules/core/needs.js';
import { recordedCallByKey, countListOrOne } from '../../modules/core/lib/keyCallUse.js';
import { recordedKeyRead, type Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { signingFieldReadCall, signingReadCall, signingWriteCall } from '../../modules/core/api/graphql/schema/signingKeyUse5815.js';
import { recordedKeyCall, countListOrOne as teamCountListOrOne } from '../../modules/team/lib/hostOperations/hostKey.js';
import { provideCoreNeeds } from '../hooks.js';

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

type Seen = { db: unknown; caller: unknown; use: KeyCallUse; countOf: unknown };

const key = { appKeyId: 'k1', appId: 'a1' };
const keyCtx = () => ({ db, appKeyId: 'k1', appId: 'a1', roles: [] }) as unknown as Context;

describe('who fills it', () => {
  it("the composition fills it with team's own recordedKeyCall", () => {
    expect(coreNeeds.providers().recordedCall).toEqual(['team']);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().recordedCall).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.use('recordedCall')).toBe(recordedKeyCall);
    expect(teamCountListOrOne).toBe(countListOrOne);
  });

  it('with nothing filling it, the default runs the call once and answers or throws exactly what it does', async () => {
    restore = coreNeeds.clearForTests();
    const answer = { rows: [1] };
    const call = vi.fn(async () => answer);
    await expect(recordedCallByKey(db, key, 'read', call, countListOrOne)).resolves.toBe(answer);
    expect(call).toHaveBeenCalledOnce();
    const error = new Error('refused');
    await expect(recordedCallByKey(db, key, 'signing', async () => { throw error; }, () => null)).rejects.toBe(error);
  });
});

describe('the reader', () => {
  it("hands the filler everything unchanged and answers the filler's own promise", () => {
    restore = coreNeeds.clearForTests();
    const handed: unknown[][] = [];
    const promise = Promise.resolve('answer');
    coreNeeds.provide('recordedCall', 'recorder', ((...args: unknown[]) => { handed.push(args); return promise; }) as never);
    const call = async () => 'x';
    const countOf = () => 7;
    expect(recordedCallByKey(db, key, 'read', call, countOf)).toBe(promise);
    expect(handed).toEqual([[db, key, 'read', call, countOf]]);
    expect(handed[0][1]).toBe(key);
  });

  it('adds no error handling: a filler that throws reaches the caller', () => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('recordedCall', 'thrower', () => { throw new Error('filler threw'); });
    expect(() => recordedCallByKey(db, key, 'read', async () => 1, null)).toThrow('filler threw');
  });
});

describe("with team's filler", () => {
  it('the call runs once; its answer and its error come back unchanged', async () => {
    const answer = [{ id: 'r1' }];
    const call = vi.fn(async () => answer);
    await expect(recordedCallByKey(db, { appKeyId: 'no-such-key', appId: 'no-such-app' }, 'read', call, countListOrOne)).resolves.toBe(answer);
    expect(call).toHaveBeenCalledOnce();
    const error = Object.assign(new Error('refused'), { extensions: { code: 'FORBIDDEN' } });
    await expect(recordedCallByKey(db, { appKeyId: 'no-such-key', appId: 'no-such-app' }, 'signing', async () => { throw error; }, () => null)).rejects.toBe(error);
  });
});

describe('at the doors', () => {
  it('recordedKeyRead hands it a read by an App key alone, and runs any other caller directly', async () => {
    restore = coreNeeds.clearForTests();
    const seen: Seen[] = [];
    coreNeeds.provide('recordedCall', 'recorder', (d, caller, use, call, countOf) => { seen.push({ db: d, caller, use, countOf }); return call(); });
    const countOf = (rows: string[]) => rows.length;
    const door = vi.fn(async () => ['a', 'b']);
    const wrapped = recordedKeyRead(door, countOf);

    await expect(wrapped({}, {}, keyCtx())).resolves.toEqual(['a', 'b']);
    expect(seen).toEqual([{ db, caller: key, use: 'read', countOf }]);

    await expect(wrapped({}, {}, { db, userId: 'u1', appKeyId: 'k1', appId: 'a1', roles: [] } as unknown as Context)).resolves.toEqual(['a', 'b']);
    expect(seen).toHaveLength(1);
    expect(door).toHaveBeenCalledTimes(2);
  });

  it('the signing doors hand it signing for a write and read for a read, once per operation for a field', async () => {
    restore = coreNeeds.clearForTests();
    const seen: Seen[] = [];
    coreNeeds.provide('recordedCall', 'recorder', (d, caller, use, call, countOf) => { seen.push({ db: d, caller, use, countOf }); return call(); });

    await expect(signingWriteCall(keyCtx(), async () => 'w')).resolves.toBe('w');
    await expect(signingReadCall(keyCtx(), async () => ['r'])).resolves.toEqual(['r']);
    const operation = keyCtx();
    await signingFieldReadCall(operation, async () => 'f');
    await signingFieldReadCall(operation, async () => 'f');
    expect(seen.map((s) => [s.use, s.caller])).toEqual([['signing', key], ['read', key], ['read', key]]);
    expect(seen[1].countOf).toBe(countListOrOne);
    expect((seen[0].countOf as (a: unknown) => unknown)('w')).toBeNull();
  });
});
