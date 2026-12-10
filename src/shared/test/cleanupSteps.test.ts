/**
 * #6153: the two steps `cleanDb` asks of the modules above `shared` (`cleanupSteps.ts`).
 *
 * Holds what the register's header states: a filler is a loader, the binding calls every loader once and at once,
 * the steps run in the order the modules were provided, a loader that fails is reported by the cleanup that needs its
 * step and by nothing else, and a process that did not load the composition gets no binding. Last, with the real
 * `cleanDb`: the first step runs before any row is removed and the second after the last rows are gone.
 *
 * Which module fills which slot, and that the steps reach `analytics`' and `billing`'s own state, is pinned where both
 * modules may be imported (`src/composition/test/testCleanup6153.test.ts`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../integrations/db/client.js';
import { NeedsNotComposedError, uncomposeNeedsForTests } from '../lib/needs.js';
import { bindCleanupSteps, testCleanupNeeds } from './cleanupSteps.js';

// Two fillers of this file's own, provided BEFORE `helpers.ts` is loaded below, so that file's binding holds them
// beside the ones the test setup provided. They record what the database looked like when `cleanDb` ran them.
const statements: string[] = [];
let keysAtWrites: number | null = null;
let statementsAtWrites: string[] | null = null;
let statementsAtForget: string[] | null = null;
testCleanupNeeds.provide('writesToFinish', 'probe', async () => async (client) => {
  statementsAtWrites = [...statements];
  keysAtWrites = await client.stampSigningKey.count();
});
testCleanupNeeds.provide('stateToForget', 'probe', async () => () => {
  statementsAtForget = [...statements];
});
const { cleanDb } = await import('./helpers.js');

/** `db`, with the text of every raw statement `cleanDb` sends through it kept in `statements`. */
const recording = new Proxy(db, {
  get(target, prop) {
    const value = Reflect.get(target, prop);
    if (prop !== '$executeRawUnsafe') return value;
    return (sql: string, ...rest: unknown[]) => {
      statements.push(sql);
      return (value as (...args: unknown[]) => unknown).call(target, sql, ...rest);
    };
  },
}) as PrismaClient;

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe('binding the steps', () => {
  it('calls every loader once, when it is called, and never again at a cleanup', async () => {
    restore = testCleanupNeeds.clearForTests();
    const got: unknown[] = [];
    let writeLoads = 0;
    let stateLoads = 0;
    let forgotten = 0;
    testCleanupNeeds.provide('writesToFinish', 'a', async () => { writeLoads += 1; return async (client) => { got.push(client); }; });
    testCleanupNeeds.provide('stateToForget', 'a', async () => { stateLoads += 1; return () => { forgotten += 1; }; });

    const steps = bindCleanupSteps();
    expect([writeLoads, stateLoads]).toEqual([1, 1]);

    await steps.finishWrites(db);
    await steps.forgetState();
    await steps.finishWrites(db);
    await steps.forgetState();
    expect([writeLoads, stateLoads]).toEqual([1, 1]);
    expect(got).toEqual([db, db]);
    expect(forgotten).toBe(2);
  });

  it('holds the fillers of the moment it was made: one provided later is not part of it', async () => {
    restore = testCleanupNeeds.clearForTests();
    const ran: string[] = [];
    testCleanupNeeds.provide('writesToFinish', 'a', async () => async () => { ran.push('write a'); });
    testCleanupNeeds.provide('stateToForget', 'a', async () => () => { ran.push('forget a'); });
    const steps = bindCleanupSteps();
    testCleanupNeeds.provide('writesToFinish', 'late', async () => async () => { ran.push('write late'); });
    testCleanupNeeds.provide('stateToForget', 'late', async () => () => { ran.push('forget late'); });

    await steps.finishWrites(db);
    await steps.forgetState();
    expect(ran).toEqual(['write a', 'forget a']);

    // A binding made now has both.
    const again = bindCleanupSteps();
    await again.finishWrites(db);
    await again.forgetState();
    expect(ran).toEqual(['write a', 'forget a', 'write a', 'write late', 'forget a', 'forget late']);
  });

  it('runs the steps in the order the modules were provided, each write step finished before the next starts', async () => {
    restore = testCleanupNeeds.clearForTests();
    const ran: string[] = [];
    // The first loader answers later than the second, and the first step takes longer than the second: neither
    // changes the order, which is the order of `provide`.
    testCleanupNeeds.provide('writesToFinish', 'first', async () => {
      await tick();
      return async () => { ran.push('first starts'); await tick(); ran.push('first ends'); };
    });
    testCleanupNeeds.provide('writesToFinish', 'second', async () => async () => { ran.push('second'); });
    testCleanupNeeds.provide('stateToForget', 'first', async () => { await tick(); return () => { ran.push('forget first'); }; });
    testCleanupNeeds.provide('stateToForget', 'second', async () => () => { ran.push('forget second'); });

    const steps = bindCleanupSteps();
    await steps.finishWrites(db);
    await steps.forgetState();
    expect(ran).toEqual(['first starts', 'first ends', 'second', 'forget first', 'forget second']);
  });

  it('with no filler, both steps do nothing', async () => {
    restore = testCleanupNeeds.clearForTests();
    const steps = bindCleanupSteps();
    await expect(steps.finishWrites(db)).resolves.toBeUndefined();
    await expect(steps.forgetState()).resolves.toBeUndefined();
  });

  it('a loader that fails is reported by the cleanup that needs its step, and by nothing else', async () => {
    restore = testCleanupNeeds.clearForTests();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      testCleanupNeeds.provide('writesToFinish', 'broken', async () => { throw new Error('the writes module did not load'); });
      testCleanupNeeds.provide('stateToForget', 'broken', async () => { throw new Error('the state module did not load'); });

      // The binding itself answers, and a file that binds and never cleans ends quietly.
      const steps = bindCleanupSteps();
      await tick();
      expect(unhandled).toEqual([]);

      await expect(steps.finishWrites(db)).rejects.toThrow('the writes module did not load');
      await expect(steps.forgetState()).rejects.toThrow('the state module did not load');
      // Every cleanup that needs the step says so, not only the first.
      await expect(steps.finishWrites(db)).rejects.toThrow('the writes module did not load');
      await tick();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a failed loader of one moment leaves the other moment working', async () => {
    restore = testCleanupNeeds.clearForTests();
    let forgotten = 0;
    testCleanupNeeds.provide('writesToFinish', 'broken', async () => { throw new Error('the writes module did not load'); });
    testCleanupNeeds.provide('stateToForget', 'fine', async () => () => { forgotten += 1; });
    const steps = bindCleanupSteps();
    await steps.forgetState();
    expect(forgotten).toBe(1);
    await expect(steps.finishWrites(db)).rejects.toThrow('the writes module did not load');
  });

  it('is refused in a process that did not load the composition, whatever the register holds', () => {
    const recompose = uncomposeNeedsForTests();
    try {
      expect(() => bindCleanupSteps()).toThrow(NeedsNotComposedError);
    } finally {
      recompose();
    }
    expect(() => bindCleanupSteps()).not.toThrow();
  });
});

describe('cleanDb', () => {
  it('runs the first step before any row is removed and the second after the last rows are gone', async () => {
    await cleanDb(db);
    // `stamp_signing_keys` is in the first statement of the cleanup.
    await db.$executeRaw`INSERT INTO stamp_signing_keys (key_material) VALUES ('cleanup-steps-6153')`;
    statements.length = 0;
    keysAtWrites = statementsAtWrites = statementsAtForget = null;

    await cleanDb(recording);

    // The first step saw the row, and nothing had been sent to the database yet.
    expect(keysAtWrites).toBe(1);
    expect(statementsAtWrites).toEqual([]);
    expect(await db.stampSigningKey.count()).toBe(0);
    // The second step ran after the last statement that removes rows, and none followed it.
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.at(-1)).toContain('usage_activity_cells');
    expect(statementsAtForget).toEqual(statements);
  });
});
