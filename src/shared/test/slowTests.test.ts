/**
 * The slow-test switch (slowTests.ts, slowTestList.ts, slowTestsSetup.ts): the mode rules, the list's shape, the
 * vitest behaviour the skip relies on, and the CI setting that keeps the merge gate running every test.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, test as baseTest } from 'vitest';
import { parse } from 'yaml';
import { commandNamesFiles } from './slowTestCommand.js';
import { SLOW_TESTS } from './slowTestList.js';
import {
  SLOW_TEST_MODE_ENV,
  collectedTestNames,
  fullTestName,
  listPath,
  resolveSlowTestMode,
  skipsTest,
  slowTestCount,
  slowTestFiles,
  slowTestsOf,
  staleSlowTests,
  workerSlowTestMode,
  type NamedTask,
} from './slowTests.js';

const ROOT = process.cwd();
const LISTED_FILE = slowTestFiles()[0];
const LISTED_NAME = SLOW_TESTS[LISTED_FILE][0];

describe('resolveSlowTestMode', () => {
  it('leaves the slow tests out of a whole-suite run and runs them when files are named', () => {
    expect(resolveSlowTestMode(undefined, false)).toBe('skip');
    expect(resolveSlowTestMode('', false)).toBe('skip');
    expect(resolveSlowTestMode('  ', false)).toBe('skip');
    expect(resolveSlowTestMode(undefined, true)).toBe('all');
    expect(resolveSlowTestMode('', true)).toBe('all');
  });

  it('follows an explicit value whatever was named', () => {
    for (const named of [false, true]) {
      expect(resolveSlowTestMode('0', named)).toBe('skip');
      expect(resolveSlowTestMode('1', named)).toBe('all');
      expect(resolveSlowTestMode('only', named)).toBe('only');
      expect(resolveSlowTestMode(' 1 ', named)).toBe('all');
    }
  });

  it('refuses any other value, so a typo cannot leave the slow tests out of a run meant to include them', () => {
    for (const bad of ['true', 'yes', 'TRUE', 'ONLY', '2', 'all', 'on']) {
      expect(() => resolveSlowTestMode(bad, false), bad).toThrow(/HADRON_TEST_SLOW must be 0, 1 or only/);
      expect(() => resolveSlowTestMode(bad, true), bad).toThrow(/HADRON_TEST_SLOW must be 0, 1 or only/);
    }
  });
});

describe('commandNamesFiles', () => {
  const argv = (...args: string[]) => ['/usr/bin/node', '/repo/node_modules/vitest/vitest.mjs', ...args];

  it('is false for a whole-suite command line, options and shards included', () => {
    expect(commandNamesFiles(argv('run'))).toBe(false);
    expect(commandNamesFiles(argv())).toBe(false);
    expect(commandNamesFiles(argv('run', '--shard=3/12'))).toBe(false);
    expect(commandNamesFiles(argv('run', '--shard=3/12', '--testTimeout=30000', '--hookTimeout=60000'))).toBe(false);
    expect(commandNamesFiles(argv('run', '--reporter=default', '--reporter=json', '--outputFile.json=/tmp/r.json'))).toBe(false);
    expect(commandNamesFiles(argv('run', '--coverage'))).toBe(false);
    expect(commandNamesFiles(argv('run', '-t', 'some test name'))).toBe(false);
    expect(commandNamesFiles(argv('list', '--filesOnly', '--json'))).toBe(false);
  });

  it('is true when the command names a file or a directory', () => {
    expect(commandNamesFiles(argv('run', 'src/modules/auth/lib/rateLimit'))).toBe(true);
    expect(commandNamesFiles(argv('run', '--shard=1/2', 'src/a.test.ts', 'src/b.test.ts'))).toBe(true);
    expect(commandNamesFiles(argv('src/a.test.ts'))).toBe(true);
    expect(commandNamesFiles(argv('run', 'src/a.test.ts', '-t', 'one test'))).toBe(true);
  });

  it('counts the ways of narrowing a run that name no file as a whole-suite run', () => {
    // Stated in CLAUDE.md: only positional files or directories switch the slow tests on.
    expect(commandNamesFiles(argv('run', '--dir', 'src/modules/auth/lib/rateLimit'))).toBe(false);
    expect(commandNamesFiles(argv('run', '--changed', 'HEAD^1'))).toBe(false);
  });

  it('counts a command line it cannot read as naming none', () => {
    expect(commandNamesFiles([])).toBe(false);
    // vitest's parser throws on this one (--silent takes no file as its value), and so does the real CLI.
    expect(commandNamesFiles(argv('run', '--silent', 'src/a.test.ts'))).toBe(false);
  });
});

describe('workerSlowTestMode', () => {
  it('reads what the config resolved and runs everything when nothing was', () => {
    expect(workerSlowTestMode({ [SLOW_TEST_MODE_ENV]: 'skip' })).toBe('skip');
    expect(workerSlowTestMode({ [SLOW_TEST_MODE_ENV]: 'only' })).toBe('only');
    expect(workerSlowTestMode({ [SLOW_TEST_MODE_ENV]: 'all' })).toBe('all');
    expect(workerSlowTestMode({})).toBe('all');
    expect(workerSlowTestMode({ [SLOW_TEST_MODE_ENV]: 'junk' })).toBe('all');
  });

  it('this worker was handed a resolved mode by vitest.config.ts', () => {
    expect(['skip', 'all', 'only']).toContain(process.env[SLOW_TEST_MODE_ENV]);
  });
});

describe('the list', () => {
  it('names existing test files, by repository-relative path', () => {
    expect(slowTestFiles().length).toBeGreaterThan(0);
    for (const file of slowTestFiles()) {
      expect(file, file).toMatch(/^(src|scripts)\/[^\\]+\.test\.(ts|mjs)$/);
      expect(existsSync(join(ROOT, file)), file).toBe(true);
    }
  });

  it('gives each file at least one name, none twice, none blank', () => {
    let count = 0;
    for (const [file, names] of Object.entries(SLOW_TESTS)) {
      expect(names.length, file).toBeGreaterThan(0);
      expect(new Set(names).size, file).toBe(names.length);
      for (const name of names) expect(name.trim(), file).not.toBe('');
      count += names.length;
    }
    expect(slowTestCount()).toBe(count);
  });

  it('does not list this file or the truncate pins, which every run must keep', () => {
    expect(slowTestsOf('src/shared/test/slowTests.test.ts')).toEqual([]);
    expect(slowTestsOf('src/composition/test/truncateRows.test.ts')).toEqual([]);
  });
});

describe('skipsTest', () => {
  it('skip leaves out exactly the listed tests, only keeps exactly them, all skips none', () => {
    expect(skipsTest('skip', LISTED_FILE, LISTED_NAME)).toBe(true);
    expect(skipsTest('skip', LISTED_FILE, 'some other test')).toBe(false);
    expect(skipsTest('skip', 'src/unlisted.test.ts', LISTED_NAME)).toBe(false);
    expect(skipsTest('only', LISTED_FILE, LISTED_NAME)).toBe(false);
    expect(skipsTest('only', LISTED_FILE, 'some other test')).toBe(true);
    expect(skipsTest('only', 'src/unlisted.test.ts', 'anything')).toBe(true);
    expect(skipsTest('all', LISTED_FILE, LISTED_NAME)).toBe(false);
    expect(skipsTest('all', 'src/unlisted.test.ts', 'anything')).toBe(false);
  });

  it('does not read a property of Object.prototype as a listed file', () => {
    expect(slowTestsOf('constructor')).toEqual([]);
    expect(skipsTest('skip', 'toString', 'anything')).toBe(false);
  });
});

describe('names', () => {
  const file: NamedTask = { name: 'src/x.test.ts', filepath: '/repo/src/x.test.ts', tasks: [] };
  const outer: NamedTask = { name: 'outer', tasks: [] };
  const inner: NamedTask = { name: 'inner', suite: outer, tasks: [] };
  const top: NamedTask = { name: 'a top-level test' };
  const nested: NamedTask = { name: 'a nested test', suite: inner };
  const direct: NamedTask = { name: 'a test of outer', suite: outer };
  inner.tasks = [nested];
  outer.tasks = [inner, direct];
  file.tasks = [top, outer];

  it('fullTestName joins the describe titles and the test title with single spaces, without the file', () => {
    expect(fullTestName(top)).toBe('a top-level test');
    expect(fullTestName(direct)).toBe('outer a test of outer');
    expect(fullTestName(nested)).toBe('outer inner a nested test');
    // A tree whose top suite points at its file (older vitest shapes) gives the same name.
    expect(fullTestName({ name: 't', suite: { name: 's', suite: file } })).toBe('s t');
  });

  it('collectedTestNames lists every test under a file with the same spelling', () => {
    expect(collectedTestNames(file)).toEqual(['a top-level test', 'outer inner a nested test', 'outer a test of outer']);
    expect(collectedTestNames({ name: 'empty', filepath: '/repo/e.test.ts' })).toEqual([]);
  });

  it('staleSlowTests reports a listed name that no collected test carries', () => {
    expect(staleSlowTests(LISTED_FILE, [...SLOW_TESTS[LISTED_FILE]])).toEqual([]);
    expect(staleSlowTests(LISTED_FILE, [])).toEqual([...SLOW_TESTS[LISTED_FILE]]);
    expect(staleSlowTests('src/unlisted.test.ts', [])).toEqual([]);
  });

  it('listPath spells a file relative to a root, with forward slashes', () => {
    expect(listPath('/repo/src/lib/a.test.ts', '/repo')).toBe('src/lib/a.test.ts');
    expect(listPath('/repo/scripts/ci/b.test.mjs', '/repo/')).toBe('scripts/ci/b.test.mjs');
  });

  describe('against the running vitest', () => {
    it('fullTestName of a live task is its describe chain and title', (ctx) => {
      expect(fullTestName(ctx.task as unknown as NamedTask)).toBe(
        'names against the running vitest fullTestName of a live task is its describe chain and title',
      );
      expect(collectedTestNames(ctx.task.file as unknown as NamedTask)).toContain(
        'names against the running vitest fullTestName of a live task is its describe chain and title',
      );
    });

    it('listPath of this file, from the worker\'s working directory, is its repository-relative path', (ctx) => {
      // What the setup file computes for every test. A worker started in another directory would match no list entry.
      expect(listPath(ctx.task.file.filepath)).toBe('src/shared/test/slowTests.test.ts');
    });
  });
});

// slowTestsSetup.ts's hooks run for this file like any other. vitest parses a hook's first parameter to find
// fixtures once a file uses `test.extend`, and refuses a hook written `(ctx) =>` for every test of that file: these
// tests would fail with FixtureParseError if the setup hooks were spelled that way.
describe('a file that uses test.extend', () => {
  const withFixture = baseTest.extend<{ answer: number }>({
    // eslint-disable-next-line no-empty-pattern
    answer: async ({}, use) => {
      await use(42);
    },
  });

  withFixture('runs a fixture test under the setup hooks', ({ answer }) => {
    expect(answer).toBe(42);
  });

  it('and a plain test beside it', () => {
    expect(true).toBe(true);
  });
});

// The skip relies on this: when a beforeEach skips a test, vitest runs none of the later beforeEach hooks and not
// the test body, and reports the test as skipped (not failed). slowTestsSetup.ts registers the first beforeEach of
// every file, so a left-out slow test pays for no cleanDb and no fixture.
describe('a skip in the first beforeEach', () => {
  const ran: string[] = [];

  describe('the skipped test', () => {
    beforeEach((ctx) => {
      ctx.skip('pinned by the suite below');
    });
    beforeEach(() => {
      ran.push('second beforeEach');
    });
    it('is never entered', () => {
      ran.push('body');
      throw new Error('a test whose first beforeEach skipped was run');
    });
  });

  describe('afterwards', () => {
    it('no later beforeEach and no body ran', () => {
      expect(ran).toEqual([]);
    });
  });

  afterAll(() => {
    expect(ran).toEqual([]);
  });
});

describe('CI keeps every test at the gate', () => {
  type Job = { env?: Record<string, unknown> };
  const workflow = parse(readFileSync(join(ROOT, '.github/workflows/test.yml'), 'utf8')) as { jobs: Record<string, Job> };

  it("the full-suite and the related-tests jobs set HADRON_TEST_SLOW to '1' for all their steps", () => {
    for (const job of ['test-shard', 'test-related']) {
      expect(workflow.jobs[job], job).toBeDefined();
      expect(workflow.jobs[job].env?.HADRON_TEST_SLOW, job).toBe('1');
    }
  });

  it('package.json offers the two explicit runs', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.test).toBe('vitest run');
    expect(pkg.scripts['test:all']).toBe('HADRON_TEST_SLOW=1 vitest run');
    expect(pkg.scripts['test:slow']).toBe('HADRON_TEST_SLOW=only vitest run');
  });
});
