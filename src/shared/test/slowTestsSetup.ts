/**
 * Applies the slow-test switch (`slowTests.ts`) in each test worker. A vitest setup file: its hooks land on every
 * test file's root suite, ahead of the file's own.
 *
 * - `beforeAll` checks the list against the file's collected tests, in every mode. A listed name that no test of the
 *   file carries (the test was renamed or deleted) fails the file and says which entry to fix: a list that silently
 *   stopped matching would put a slow test back into every run, and nobody would see why the suite grew.
 * - `beforeEach` skips a test the mode leaves out. It is the first `beforeEach` to run, and vitest stops a test's
 *   remaining `beforeEach` hooks and its body when one skips, so a skipped test pays for no `cleanDb` and no
 *   per-test fixture. What still runs: the `beforeAll` / `afterAll` hooks of the file and of its describe blocks
 *   (even when every test under them is left out), and the test's `afterEach` hooks; an error an `afterEach` raises
 *   on a test that never started is dropped by vitest (the test stays skipped).
 *
 * The `beforeEach` is registered in every mode, `all` included (where it skips nothing), so the merge gate, which
 * runs in `all`, executes this hook for every test and a break in it cannot hide until someone's local run.
 *
 * Both hooks take their first parameter as a destructuring pattern: vitest parses it to find fixtures, and refuses
 * any other spelling for a test built with `test.extend` (pinned in slowTests.test.ts).
 */
import { beforeAll, beforeEach } from 'vitest';
import {
  SLOW_TEST_SKIP_NOTE,
  collectedTestNames,
  fullTestName,
  listPath,
  skipsTest,
  staleSlowTests,
  workerSlowTestMode,
  type NamedTask,
} from './slowTests.js';

const mode = workerSlowTestMode();

// eslint-disable-next-line no-empty-pattern
beforeAll(({}, file) => {
  const filepath = (file as unknown as { filepath?: string }).filepath;
  if (!filepath) return;
  const rel = listPath(filepath);
  const stale = staleSlowTests(rel, collectedTestNames(file as unknown as NamedTask));
  if (stale.length > 0) {
    throw new Error(
      `src/shared/test/slowTestList.ts names ${stale.length} test(s) that ${rel} no longer has: ${stale.map((n) => JSON.stringify(n)).join(', ')}. ` +
        'Rename or remove the entry (a full test name is its describe titles and its own, joined by spaces).',
    );
  }
});

beforeEach(({ task, skip }) => {
  if (skipsTest(mode, listPath(task.file.filepath), fullTestName(task as unknown as NamedTask))) {
    skip(mode === 'skip' ? SLOW_TEST_SKIP_NOTE : 'not a listed slow test (HADRON_TEST_SLOW=only)');
  }
});
