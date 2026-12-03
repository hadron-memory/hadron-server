/**
 * Applies the slow-test switch (`slowTests.ts`) in each test worker. A vitest setup file: its hooks land on every
 * test file's root suite, ahead of the file's own.
 *
 * - `beforeAll` checks the list against the file's collected tests, in every mode. A listed name that no test of the
 *   file carries (the test was renamed or deleted) fails the file and says which entry to fix: a list that silently
 *   stopped matching would put a slow test back into every run, and nobody would see why the suite grew.
 * - `beforeEach` skips a test the mode leaves out. It is the first `beforeEach` to run, and vitest stops a test's
 *   remaining `beforeEach` hooks when one skips, so a skipped test pays for no `cleanDb` and no fixture. Its
 *   `afterEach` hooks still run; an error one of them raises on a test that never started is dropped by vitest (the
 *   test stays skipped).
 */
import path from 'node:path';
import { beforeAll, beforeEach } from 'vitest';
import {
  SLOW_TEST_SKIP_NOTE,
  collectedTestNames,
  fullTestName,
  skipsTest,
  staleSlowTests,
  workerSlowTestMode,
  type NamedTask,
} from './slowTests.js';

/** A file's path as the list spells it: relative to the repository root, forward slashes. */
function listPath(filepath: string): string {
  return path.relative(process.cwd(), filepath).split(path.sep).join('/');
}

const mode = workerSlowTestMode();

// vitest 4 hands a suite hook its fixtures first (it must be written as a destructuring pattern) and the suite second.
// eslint-disable-next-line no-empty-pattern
beforeAll(({}, file) => {
  const filepath = (file as unknown as { filepath?: string }).filepath;
  if (!filepath) return;
  const rel = listPath(filepath);
  const stale = staleSlowTests(rel, collectedTestNames(file as unknown as NamedTask));
  if (stale.length > 0) {
    throw new Error(
      `src/test/slowTestList.ts names ${stale.length} test(s) that ${rel} no longer has: ${stale.map((n) => JSON.stringify(n)).join(', ')}. ` +
        'Rename or remove the entry (a full test name is its describe titles and its own, joined by spaces).',
    );
  }
});

if (mode !== 'all') {
  beforeEach((ctx) => {
    const rel = listPath(ctx.task.file.filepath);
    if (skipsTest(mode, rel, fullTestName(ctx.task as unknown as NamedTask))) {
      ctx.skip(mode === 'skip' ? SLOW_TEST_SKIP_NOTE : 'not a listed slow test (HADRON_TEST_SLOW=only)');
    }
  });
}
