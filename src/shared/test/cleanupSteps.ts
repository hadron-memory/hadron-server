/**
 * What `cleanDb` asks of the modules above `shared` (#6153).
 *
 * `cleanDb` (`helpers.ts`) empties every table between tests. Two modules keep something in the process that has to
 * follow the rows: `analytics` has usage writes still in flight, which must finish before any row is removed (#1189),
 * and `billing` caches price rows, which must be forgotten once they are gone (#5021). `shared` may import neither
 * module, so each step is a slot of this register (`shared/lib/needs.ts`), and a module that gains such state adds its
 * own filler instead of an import here.
 *
 * | Slot | When `cleanDb` runs it | Filled by |
 * |---|---|---|
 * | `writesToFinish` | first, before any row is removed | `analytics` (the usage recorder's writes in flight) |
 * | `stateToForget` | after the rows are gone, before the chat index is put back | `billing` (the price cache) |
 *
 * **The register is the tests' own.** Only the test setup fills it (`src/composition/test/registerHooks.ts`); the
 * server's composition (`src/composition/hooks.ts`) does not know it, and no file outside a test imports this one.
 *
 * **A filler is a loader, and `helpers.ts` calls it when that file is loaded.** Both steps act on what a module keeps
 * at module scope (the recorder's pending writes, the price cache), so it matters WHICH instance of the module a step
 * reaches once a test has called `vi.resetModules()`. The static imports these slots replace bound the instance that
 * was current when `helpers.ts` was evaluated, and a loader called at that moment binds the same one. A step looked
 * up at the time of the cleanup would reach whatever instance a reset had left current, and the writes of the code the
 * test file imported at its top would no longer be waited for.
 *
 * A loader also must not load its module before it is called: the setup file is evaluated before the test file's
 * `vi.mock` calls take effect (the same rule as the handlers in `registerHooks.ts`).
 */
import type { PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds, type Several } from '../lib/needs.js';

export interface TestCleanupNeeds {
  /** Loads the step that waits for a module's writes still in flight on `db`. The steps run in the order provided. */
  writesToFinish: Several<() => Promise<(db: PrismaClient) => Promise<void>>>;
  /** Loads the step that drops what a module keeps in the process about rows. The steps run in the order provided. */
  stateToForget: Several<() => Promise<() => void>>;
}

export const testCleanupNeeds = defineNeeds<TestCleanupNeeds>('shared/test', {
  writesToFinish: { several: true },
  stateToForget: { several: true },
});

/** The steps as one loading of `helpers.ts` bound them. */
export interface CleanupSteps {
  /** Wait for every module's writes in flight on `db`. */
  finishWrites(db: PrismaClient): Promise<void>;
  /** Drop every module's state about rows. */
  forgetState(): Promise<void>;
}

/**
 * Call every loader now and answer the steps they load. `helpers.ts` calls this once, at module scope.
 *
 * A loader that fails is reported by the cleanup that needs its step, as a failed static import was reported by the
 * file that made it; the two `catch` lines only keep a file that never cleans from ending with an unhandled rejection.
 */
export function bindCleanupSteps(): CleanupSteps {
  const writes = Promise.all(testCleanupNeeds.each('writesToFinish').map((load) => load()));
  const state = Promise.all(testCleanupNeeds.each('stateToForget').map((load) => load()));
  writes.catch(() => {});
  state.catch(() => {});
  return {
    async finishWrites(db) {
      for (const step of await writes) await step(db);
    },
    async forgetState() {
      for (const step of await state) step();
    },
  };
}
