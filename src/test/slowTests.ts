/**
 * The slow-test switch: which tests a plain `pnpm test` leaves out, and how to run them.
 *
 * A handful of tests take 5 to 120 seconds each because of what they pin: a real rate window that has to elapse, a
 * statement timeout that has to fire, a migration replayed from empty, an inner vitest run. Together they are about a
 * tenth of the suite's summed test time for a quarter of a percent of its tests. A run of the WHOLE suite on a
 * developer machine leaves them out; they still run
 *
 *   - when the command names files or directories (`pnpm test src/lib/rateLimit` runs every test in there, slow ones
 *     included: a targeted run is the case where the slow pin is the one that matters),
 *   - with `HADRON_TEST_SLOW=1` (everything; CI sets it, so the merge gate is unchanged),
 *   - with `pnpm test:slow` (`HADRON_TEST_SLOW=only`: just the listed tests).
 *
 * The list is `slowTestList.ts`. This module holds the rules; `slowTestsSetup.ts` applies them in each worker and
 * `vitest.config.ts` resolves the mode once, in the main process (`slowTestCommand.ts` reads the command line there).
 */
import path from 'node:path';
import { SLOW_TESTS } from './slowTestList.js';

/** `skip`: leave the listed tests out. `all`: run everything. `only`: run nothing but the listed tests. */
export type SlowTestMode = 'skip' | 'all' | 'only';

/** The env variable a person sets, and the one `vitest.config.ts` hands each worker with the resolved mode. */
export const SLOW_TEST_ENV = 'HADRON_TEST_SLOW';
export const SLOW_TEST_MODE_ENV = 'HADRON_TEST_SLOW_MODE';

/** The note a skipped slow test carries in the report. */
export const SLOW_TEST_SKIP_NOTE = 'slow test: left out of a whole-suite run; HADRON_TEST_SLOW=1 or naming its file runs it';

/**
 * The mode of this run, from `HADRON_TEST_SLOW` and whether the command named files.
 *
 * Unset or empty: `all` when files were named, `skip` for a whole-suite run. `0` is `skip` and `1` is `all`, whatever
 * was named; `only` is `only`. Any other value throws: a typo (`true`, `yes`) must not quietly leave the slow tests
 * out of a run that was meant to gate on them.
 */
export function resolveSlowTestMode(raw: string | undefined, namedFiles: boolean): SlowTestMode {
  const value = (raw ?? '').trim();
  if (value === '') return namedFiles ? 'all' : 'skip';
  if (value === '0') return 'skip';
  if (value === '1') return 'all';
  if (value === 'only') return 'only';
  throw new Error(`${SLOW_TEST_ENV} must be 0, 1 or only (or unset), got: ${JSON.stringify(raw)}`);
}

/** The mode a worker runs under: what `vitest.config.ts` resolved, or `all` outside this config (no skipping). */
export function workerSlowTestMode(env: NodeJS.ProcessEnv = process.env): SlowTestMode {
  const mode = env[SLOW_TEST_MODE_ENV];
  return mode === 'skip' || mode === 'only' ? mode : 'all';
}

/**
 * A test file's path as the list spells it: relative to `root`, forward slashes. `root` is the worker's working
 * directory, which vitest sets to the project root (slowTests.test.ts pins that for the running vitest: with another
 * working directory no path would match, and the skip and the stale-entry check would both go quiet).
 */
export function listPath(filepath: string, root: string = process.cwd()): string {
  return path.relative(root, filepath).split(path.sep).join('/');
}

/** The files the list names, relative to the repository root. */
export function slowTestFiles(): string[] {
  return Object.keys(SLOW_TESTS);
}

/** How many tests the list names. */
export function slowTestCount(): number {
  return Object.values(SLOW_TESTS).reduce((n, names) => n + names.length, 0);
}

/** The listed full test names of one file (repository-relative, forward slashes); empty for an unlisted file. */
export function slowTestsOf(file: string): readonly string[] {
  return Object.hasOwn(SLOW_TESTS, file) ? SLOW_TESTS[file] : [];
}

/** A task of vitest's collected tree, as far as this module reads it. Only a file carries `filepath`. */
export interface NamedTask {
  name: string;
  filepath?: string;
  suite?: NamedTask;
  tasks?: NamedTask[];
}

/**
 * A test's full name as vitest's JSON reporter prints it (`fullName`): the titles of its `describe` blocks and its
 * own, joined by single spaces. The file is not part of it.
 */
export function fullTestName(task: NamedTask): string {
  const titles: string[] = [];
  for (let t: NamedTask | undefined = task; t && t.filepath === undefined; t = t.suite) titles.unshift(t.name);
  return titles.join(' ');
}

/** Every test's full name under a collected file or suite, whatever its mode (skipped and todo tests included). */
export function collectedTestNames(root: NamedTask, prefix: string[] = []): string[] {
  const names: string[] = [];
  for (const task of root.tasks ?? []) {
    if (task.tasks) names.push(...collectedTestNames(task, [...prefix, task.name]));
    else names.push([...prefix, task.name].join(' '));
  }
  return names;
}

/** The listed names of `file` that no collected test carries: a renamed or deleted test the list still names. */
export function staleSlowTests(file: string, collected: readonly string[]): string[] {
  const have = new Set(collected);
  return slowTestsOf(file).filter((name) => !have.has(name));
}

/** Whether a test is left out under `mode`. */
export function skipsTest(mode: SlowTestMode, file: string, fullName: string): boolean {
  if (mode === 'all') return false;
  const listed = slowTestsOf(file).includes(fullName);
  return mode === 'skip' ? listed : !listed;
}
