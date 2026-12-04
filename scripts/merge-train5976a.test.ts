/** #5976 slice A: attribution, rerun boundary and runner integrity of the merge-train test step. */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — plain .mjs module without declarations
import { testTrain, runBuiltSuite, execSuiteCommand } from './merge-train-test.mjs';

const CLEAN = JSON.stringify({ version: 1, unhandledErrors: 0 });
const REPORTER = fileURLToPath(new URL('./merge-train-unhandled-reporter.mjs', import.meta.url));
type Pr = { number: number };
const batch = {
  repo: 'hadron-memory/hadron-server', base: 'a'.repeat(40), head: 'b'.repeat(40),
  worktree: '/disk/train', historical: false, diagnostic: false,
  merged: [1, 2, 3, 4].map((n) => ({ number: n, head: String(n).repeat(40), ref: `w/p${n}`, commit: 'c'.repeat(40) })),
  dropped: [],
};
const rebuild = vi.fn(async (prs: Pr[]) => ({ ...batch, merged: prs }));
const ids = (b: { merged: Pr[] }) => b.merged.map((p) => p.number);
const T = (file: string, ...tests: string[]) => ({ file, tests });
const fail = (...fs: ReturnType<typeof T>[]) => ({ status: 'FAIL', failures: fs, executed: fs });
const pass = (...ran: ReturnType<typeof T>[]) => ({ status: 'PASS', failures: [], executed: ran });
const A = T('src/a.test.ts', 'a breaks');
const B = T('src/b.test.ts', 'b breaks');

/** A suite whose failures are a function of which PRs it holds; a rerun reports what it ran. */
const suiteBy = (failuresFor: (n: number[]) => ReturnType<typeof T>[]) => async (b: { merged: Pr[] }, files: string[] | null) => {
  const fs = failuresFor(ids(b)).filter((f) => !files || files.includes(f.file));
  return fs.length ? fail(...fs) : pass(...(files ?? []).map((f) => T(f, 'ran')));
};

describe('#5976 item 1: multiple culprits and reproduced failures', () => {
  it('attributes to PR 1 only the failure its subset reproduces, and keeps the full batch failure', async () => {
    const runSuite = suiteBy((n) => [...(n.includes(1) ? [A] : []), ...(n.includes(2) ? [B] : [])]);
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('FAIL');
    expect(result.failures).toEqual([A, B]);
    expect(result.culprit).toEqual({ number: 1, head: '1'.repeat(40), failures: [A] });
  });
  it('does not invent a culprit for an interaction-only failure', async () => {
    const runSuite = suiteBy((n) => (n.includes(1) && n.includes(3) ? [A] : []));
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('FAIL');
    expect(result.culprit).toBeNull();
  });
  it('does not blame a PR for a failure the base already has', async () => {
    const result = await testTrain(batch, { runSuite: suiteBy((n) => (n.length || true ? [A] : [])), rebuild });
    expect(result.culprit).toBeNull();
    expect(result.reason).toMatch(/base/);
  });
  it('still blames PR 1 for A when the base fails only an unrelated B', async () => {
    const runSuite = suiteBy((n) => [B, ...(n.includes(1) ? [A] : [])]);
    const result = await testTrain(batch, { runSuite, rebuild });
    // B is on the base and A is not, so PR 1 owns A alone.
    expect(result.culprit).toEqual({ number: 1, head: '1'.repeat(40), failures: [A] });
  });
  it('finds a regression in the second half when the base fails B and both halves reproduce B', async () => {
    const runSuite = suiteBy((n) => [B, ...(n.includes(3) ? [A] : [])]);
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.culprit).toEqual({ number: 3, head: '3'.repeat(40), failures: [A] });
  });
  it('keeps a stable failure that sits beside a flaky one on the base', async () => {
    // B flakes on the base only; PR 2 consistently fails A and B.
    let baseRuns = 0;
    const runSuite = async (b: { merged: Pr[] }, files: string[] | null) => {
      if (!b.merged.length) {
        baseRuns += 1;
        if (!files) return fail(B);
        return pass(...files.map((f) => T(f, B.tests[0])));
      }
      const fs = (b.merged.some((p) => p.number === 2) ? [A, B] : []).filter((f) => !files || files.includes(f.file));
      return fs.length ? fail(...fs) : pass(...(files ?? []).map((f) => T(f, 'ran')));
    };
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(baseRuns).toBe(2);
    expect(result.culprit).toEqual({ number: 2, head: '2'.repeat(40), failures: [A] });
  });
  it('names the flake reason when everything the batch failed flakes on the base', async () => {
    const runSuite = async (b: { merged: Pr[] }, files: string[] | null) => {
      if (!b.merged.length) return files ? pass(...files.map((f) => T(f, 'a breaks'))) : fail(A);
      return files ? fail(...[A].filter((f) => files.includes(f.file))) : fail(A);
    };
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.culprit).toBeNull();
    expect(result.reason).toMatch(/flaky on the base/);
  });
  it('records ERROR, not FAIL, when the base run or a bisect run cannot be trusted after a failing batch', async () => {
    const executedMissing = (files: string[] | null) => (files ? { status: 'PASS', failures: [] } : fail(A));
    // Base: first run fails A, its rerun passes without the executed record.
    const baseBad = await testTrain(batch, { runSuite: async (b: { merged: Pr[] }, files: string[] | null) => (b.merged.length ? (files ? fail(A) : fail(A)) : executedMissing(files)), rebuild });
    expect(baseBad).toMatchObject({ suite: 'ERROR', culprit: null });
    expect(baseBad.reason).toMatch(/executed tests is missing or malformed/);
    // Bisect: the base is clean, then a half's rerun is malformed.
    const bisectBad = await testTrain(batch, { runSuite: async (b: { merged: Pr[] }, files: string[] | null) => (!b.merged.length ? pass(...(files ?? []).map((f) => T(f, 'ran'))) : b.merged.length === 4 ? (files ? fail(A) : fail(A)) : executedMissing(files)), rebuild });
    expect(bisectBad.suite).toBe('ERROR');
    expect(bisectBad.culprit).toBeNull();
    // An unknown exit on the base run is an error too.
    const unknown = await testTrain(batch, { runSuite: async (b: { merged: Pr[] }, files: string[] | null) => (b.merged.length ? fail(A) : { status: 'ERROR', failures: [], reason: 'suite command exit status unknown' }), rebuild });
    expect(unknown).toMatchObject({ suite: 'ERROR', culprit: null });
    expect(unknown.reason).toMatch(/exit status unknown/);
  });
  it('reports a FAIL with no culprit as an ordinary result', async () => {
    const result = await testTrain(batch, { runSuite: suiteBy((n) => (n.includes(1) && n.includes(3) ? [A] : [])), rebuild });
    expect(result).toMatchObject({ suite: 'FAIL', culprit: null, failures: [A] });
    expect(result.reason).toBeTruthy();
  });
});

describe('#5976 item 2: rerun boundary', () => {
  const first = fail(A);
  const run = (rerun: unknown) => testTrain(batch, { runSuite: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(rerun), rebuild });
  const refused = async (rerun: unknown, reason = /executed tests is missing or malformed/) => {
    const r = await run(rerun);
    expect(r.suite).toBe('ERROR');
    expect(r.reason).toMatch(reason);
    expect(r.culprit).toBeNull();
    expect(r.flaky).toEqual([]);
    return r;
  };
  it('refuses a passing rerun with no executed record', async () => { await refused({ status: 'PASS', failures: [] }); });
  it('refuses a failing rerun with no executed record', async () => { await refused({ status: 'FAIL', failures: [A] }); });
  it('refuses a malformed executed field', async () => {
    for (const executed of ['x', {}, [null], [{ file: 'src/a.test.ts' }], [{ file: 'src/a.test.ts', tests: 'a breaks' }], [{ file: 'src/a.test.ts', tests: [1] }], [{ tests: ['a breaks'] }]]) {
      await refused({ status: 'PASS', failures: [], executed });
    }
  });
  it('refuses a contradictory rerun that says PASS and lists the failure', async () => {
    await refused({ status: 'PASS', failures: [A], executed: [A] }, /rerun did not complete/);
  });
  it('refuses malformed failure records, in the first run and in the rerun', async () => {
    for (const failures of [[null], ['x'], [{ file: 'src/a.test.ts', tests: 'a breaks' }], [{ file: 'src/a.test.ts', tests: [1] }]]) {
      await refused({ status: 'FAIL', failures, executed: [A] }, /rerun did not complete|did not identify/);
    }
    const bad = await testTrain(batch, { runSuite: vi.fn().mockResolvedValueOnce({ status: 'FAIL', failures: [{ file: 'src/a.test.ts', tests: [1] }] }), rebuild });
    expect(bad.suite).toBe('ERROR');
    const noFile = await run({ status: 'FAIL', failures: [{ tests: ['a breaks'] }], executed: [A] });
    expect(noFile.suite).toBe('ERROR');
  });
  it('refuses a duplicate record for a requested file', async () => {
    await refused({ status: 'PASS', failures: [], executed: [T('src/a.test.ts', 'a breaks'), T('src/a.test.ts', 'a breaks')] });
  });
  it('refuses a rerun that omits a requested file', async () => {
    const two = fail(A, B);
    const r = await testTrain(batch, { runSuite: vi.fn().mockResolvedValueOnce(two).mockResolvedValueOnce(pass(T('src/a.test.ts', 'a breaks'))), rebuild });
    expect(r.suite).toBe('ERROR');
    expect(r.reason).toMatch(/executed tests is missing or malformed/);
  });
  it('refuses a rerun that skipped the failing test', async () => { await refused(pass(T('src/a.test.ts', 'other')), /did not run every/); });
  it('accepts a valid passing rerun as a flake', async () => {
    const r = await run(pass(T('src/a.test.ts', 'a breaks')));
    expect(r).toMatchObject({ suite: 'PASS', flaky: [A] });
  });
  it('accepts a reproduced collection failure with an empty tests array', async () => {
    const col = { status: 'FAIL', failures: [T('src/a.test.ts')], executed: [T('src/a.test.ts')] };
    const r = await testTrain(batch, { runSuite: vi.fn().mockResolvedValueOnce(col).mockResolvedValueOnce(col).mockResolvedValue(pass(T('src/a.test.ts', 'ran'))), rebuild });
    expect(r.suite).toBe('FAIL');
    expect(r.failures).toEqual([T('src/a.test.ts')]);
  });
  it('treats a collection failure that recovers with tests as a flake, and one that ran nothing as an error', async () => {
    const col = { status: 'FAIL', failures: [T('src/a.test.ts')], executed: [T('src/a.test.ts')] };
    const ok = await testTrain(batch, { runSuite: vi.fn().mockResolvedValueOnce(col).mockResolvedValueOnce(pass(T('src/a.test.ts', 'recovered'))), rebuild });
    expect(ok.suite).toBe('PASS');
    const none = await testTrain(batch, { runSuite: vi.fn().mockResolvedValueOnce(col).mockResolvedValueOnce(pass(T('src/a.test.ts'))), rebuild });
    expect(none.suite).toBe('ERROR');
  });
});

describe('#5976 item 3: runner failures', () => {
  const report = { numTotalTests: 1, numFailedTests: 0, numFailedTestSuites: 0, testResults: [{ name: '/disk/train/src/a.test.ts', status: 'passed', assertionResults: [{ status: 'passed', fullName: 'ok' }] }] };
  const opts = { tmpdir: '/disk/tmp', reportPath: '/disk/tmp/r.json' };
  it('an unknown exit status is an ERROR even beside a readable passing report', async () => {
    for (const code of [null, undefined, 'x', NaN]) {
      const run = async (_c: string, _a: string[], o: { report?: string }) => ({ code, report: o.report ? JSON.stringify(report) : undefined });
      const r = await runBuiltSuite(batch, ['src/a.test.ts'], { run, ...opts });
      expect(r.status).toBe('ERROR');
      expect(r.reason).toMatch(/exit status unknown/);
      expect(r.failures).toEqual([]);
    }
  });
  it('names the signal or spawn error that left the exit status unknown', async () => {
    const run = async () => ({ code: null, signal: 'SIGTERM', error: 'spawn pnpm ENOENT', report: JSON.stringify(report) });
    const r = await runBuiltSuite(batch, ['src/a.test.ts'], { run, ...opts });
    expect(r.reason).toMatch(/signal SIGTERM, error: spawn pnpm ENOENT/);
  });
  it('a real vitest-shaped report passes through runBuiltSuite, skipped tests excluded from executed', async () => {
    const real = { ...report, numTotalTests: 2, testResults: [{ name: '/disk/train/src/a.test.ts', status: 'passed', assertionResults: [{ status: 'passed', fullName: 'ok' }, { status: 'skipped', fullName: 'later' }] }] };
    const run = async (_c: string, _a: string[], o: { report?: string }) => ({ code: 0, report: o.report ? JSON.stringify(real) : undefined, unhandledReport: CLEAN });
    const r = await runBuiltSuite(batch, ['src/a.test.ts'], { run, ...opts });
    expect(r).toEqual({ status: 'PASS', failures: [], executed: [{ file: 'src/a.test.ts', tests: ['ok'] }] });
  });
  it('a child killed by a signal reports no exit code, not exit 1', () => {
    const r = execSuiteCommand(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL")'], { cwd: tmpdir(), env: process.env });
    expect(r.code).toBeNull();
    expect(r.signal).toBe('SIGKILL');
  });
  it('a command that cannot start reports no exit code', () => {
    const r = execSuiteCommand('/nonexistent/merge-train-5976', [], { cwd: tmpdir(), env: process.env });
    expect(r.code).toBeNull();
    expect(r.error).toBeTruthy();
  });
  it('forwards command, arguments, cwd and environment to the child unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt5976-'));
    try {
      const out = join(dir, 'seen.json');
      const odd = ['--flag=a b', '-x', "it's", '$HOME', 'ünï code', ''];
      const script = `require('fs').writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), v: process.env.MT5976 }))`;
      const r = execSuiteCommand(process.execPath, ['-e', script, out, ...odd], { cwd: dir, env: { ...process.env, MT5976: 'yes' } });
      expect(r.code).toBe(0);
      const seen = JSON.parse(readFileSync(out, 'utf8'));
      expect(seen.v).toBe('yes');
      expect(seen.cwd).toMatch(/mt5976-/);
      expect(seen.argv).toEqual(odd);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('runBuiltSuite hands the requested files, in order, after the fixed reporter arguments', async () => {
    const calls: string[][] = [];
    const run = async (_c: string, a: string[], o: { report?: string }) => {
      calls.push(a);
      return { code: 0, unhandledReport: CLEAN, report: o.report ? JSON.stringify({ ...report, testResults: [{ name: '/disk/train/src/a b.test.ts', status: 'passed', assertionResults: [{ status: 'passed', fullName: 'ok' }] }, { name: '/disk/train/src/c.test.ts', status: 'passed', assertionResults: [{ status: 'passed', fullName: 'ok' }] }] }) : undefined };
    };
    const r = await runBuiltSuite(batch, ['src/a b.test.ts', 'src/c.test.ts'], { run, ...opts });
    expect(r.status).toBe('PASS');
    expect(calls).toEqual([['vitest', 'run', '--reporter=json', `--reporter=${REPORTER}`, '--outputFile', '/disk/tmp/r.json', 'src/a b.test.ts', 'src/c.test.ts']]);
  });
  it('refuses an option-like or traversing file argument before running anything', async () => {
    const run = vi.fn();
    for (const bad of ['--bail', '-x', '../x.test.ts', 'src/../../x', '/etc/passwd']) {
      expect((await runBuiltSuite(batch, [bad], { run, ...opts })).status).toBe('ERROR');
    }
    expect(run).not.toHaveBeenCalled();
  });
});
