/** #6011: an unhandled Vitest error in the first run must not be turned into a green batch by a passing focused retry. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { execSuiteCommand, runBuiltSuite, testTrain } from './merge-train-test.mjs';

const CLEAN = JSON.stringify({ version: 1, unhandledErrors: 0 });
const A_FAILING = "import { it, expect } from 'vitest';\nit('a fails', () => { expect(1).toBe(2); });\n";
const A_PASSING = "import { it, expect } from 'vitest';\nit('a fails', () => { expect(1).toBe(1); });\n";
const B_UNHANDLED = "import { it } from 'vitest';\nit('b passes but throws later', async () => { setTimeout(() => { throw new Error('boom'); }, 0); await new Promise((r) => setTimeout(r, 50)); });\n";
const B_CLEAN = "import { it } from 'vitest';\nit('b passes', () => {});\n";

/** A real Vitest checkout: two synthetic files, the repository's own Vitest through a symlink, no repository config. */
function checkout(a: string, b: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'train6011-')));
  symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'vitest.config.mjs'), "export default { test: { include: ['src/**/*.test.ts'] } };\n");
  writeFileSync(join(dir, 'src/a.test.ts'), a);
  writeFileSync(join(dir, 'src/b.test.ts'), b);
  return dir;
}

/** Only the Vitest step is real; install, generate and typecheck are stubbed. `onRerun` runs before a focused retry. */
function realRunner(dir: string, onRerun?: () => void) {
  return async (_command: string, args: string[], opts: Record<string, unknown>) => {
    if (!opts.report) return { code: 0 };
    if (args.some((a) => a.endsWith('.test.ts')) && onRerun) onRerun(); // a focused retry names its file
    // `pnpm vitest` needs a package manifest and a dependency check; run the same Vitest binary directly.
    return execSuiteCommand(process.execPath, [join(process.cwd(), 'node_modules/vitest/vitest.mjs'), ...args.slice(1)], opts);
  };
}

const batchFor = (dir: string) => ({
  repo: 'hadron-memory/hadron-server', base: 'a'.repeat(40), head: 'b'.repeat(40), worktree: dir, historical: false, diagnostic: false,
  merged: [{ number: 1, head: '1'.repeat(40) }], dropped: [],
});

describe('#6011 unhandled Vitest error', () => {
  it('does not report PASS when the first run had an unhandled error and a retry of the failing file passes', async () => {
    const dir = checkout(A_FAILING, B_UNHANDLED);
    try {
      let reruns = 0;
      const run = realRunner(dir, () => { reruns++; writeFileSync(join(dir, 'src/a.test.ts'), A_PASSING); });
      const runSuite = (b: unknown, files: string[] | null) => runBuiltSuite(b, files, { run, tmpdir: dir, reportPath: join(dir, 'report.json'), workers: 1 });
      const result = await testTrain(batchFor(dir), { runSuite, rebuild: async () => { throw new Error('unexpected rebuild'); } });
      expect(reruns).toBe(0); // the unhandled error stops the batch before any focused retry
      expect(result.suite).not.toBe('PASS');
      expect(result.reason).toMatch(/unhandled error/i);
      expect(result.flaky).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  it('still passes a pure assertion flake that the retry greens, with the unhandled-error record clean', async () => {
    const dir = checkout(A_FAILING, B_CLEAN);
    try {
      let reruns = 0;
      const run = realRunner(dir, () => { reruns++; writeFileSync(join(dir, 'src/a.test.ts'), A_PASSING); });
      const runSuite = (b: unknown, files: string[] | null) => runBuiltSuite(b, files, { run, tmpdir: dir, reportPath: join(dir, 'report.json'), workers: 1 });
      const result = await testTrain(batchFor(dir), { runSuite, rebuild: async () => { throw new Error('unexpected rebuild'); } });
      expect(reruns).toBe(1);
      expect(result.suite).toBe('PASS');
      expect(result.flaky).toEqual([{ file: 'src/a.test.ts', tests: ['a fails'] }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  it('fails closed on an unhandled error even when no test failed', async () => {
    const dir = checkout(A_PASSING, B_UNHANDLED);
    try {
      const result = await runBuiltSuite(batchFor(dir), null, { run: realRunner(dir), tmpdir: dir, reportPath: join(dir, 'report.json'), workers: 1 });
      expect(result.status).toBe('ERROR');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});

describe('#6011 fail closed when the distinction is unavailable', () => {
  const report = { numTotalTests: 1, numFailedTestSuites: 0, numFailedTests: 0, testResults: [{ name: '/w/src/a.test.ts', status: 'passed', assertionResults: [{ status: 'passed', fullName: 'a' }] }] };
  const batch = { worktree: '/w' };
  const go = (unhandled: string | undefined) => runBuiltSuite(batch, ['src/a.test.ts'], {
    run: async () => ({ code: 0, report: JSON.stringify(report), unhandledReport: unhandled }), tmpdir: '/t', reportPath: '/t/r.json' });
  it('refuses a missing, malformed or negative record and accepts only a readable zero', async () => {
    for (const bad of [undefined, '', 'nope', '{}', JSON.stringify({ version: 1, unhandledErrors: -1 }), JSON.stringify({ version: 2, unhandledErrors: 0 }), JSON.stringify({ version: 1, unhandledErrors: 1.5 })]) {
      expect((await go(bad)).status).toBe('ERROR');
    }
    expect((await go(JSON.stringify({ version: 1, unhandledErrors: 2 }))).reason).toMatch(/2 unhandled/);
    expect((await go(CLEAN)).status).toBe('PASS');
  });
});

describe('#6011 sidecar hygiene (blind review of a912fee5)', () => {
  it('returns a structured error when the stale sidecar cannot be cleared, and starts nothing', async () => {
    const dir = checkout(A_PASSING, B_CLEAN);
    try {
      const reportPath = join(dir, 'report.json');
      mkdirSync(join(`${reportPath}.unhandled`, 'not-empty'), { recursive: true }); // a non-empty directory where the file belongs
      let started = 0;
      const run = async (c: string, a: string[], o: Record<string, unknown>) => {
        if (!o.report) return { code: 0 };
        const r = execSuiteCommand(c, a, o);
        if (!r.cleanupError) started++;
        return r;
      };
      const result = await runBuiltSuite(batchFor(dir), null, { run, tmpdir: dir, reportPath, workers: 1 });
      expect(result.status).toBe('ERROR');
      expect(result.reason).toMatch(/cannot clear .*report\.json\.unhandled/);
      expect(started).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not reuse a stale zero-error sidecar when a run writes a report but no record', async () => {
    const dir = checkout(A_PASSING, B_CLEAN);
    try {
      const reportPath = join(dir, 'report.json');
      writeFileSync(`${reportPath}.unhandled`, CLEAN); // left by an earlier invocation
      const report = JSON.stringify({ numTotalTests: 1, numFailedTests: 0, numFailedTestSuites: 0,
        testResults: [{ name: `${dir}/src/a.test.ts`, status: 'passed', assertionResults: [{ status: 'passed', fullName: 'a' }] }] });
      // A child that writes valid Vitest JSON and never the sidecar.
      const run = async (_c: string, _a: string[], o: Record<string, unknown>) => {
        if (!o.report) return { code: 0 };
        return execSuiteCommand(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(reportPath)}, ${JSON.stringify(report)})`], o);
      };
      const result = await runBuiltSuite(batchFor(dir), null, { run, tmpdir: dir, reportPath, workers: 1 });
      expect(result.status).toBe('ERROR');
      expect(result.reason).toMatch(/unhandled-error record/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
