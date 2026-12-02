/** #5905: deterministic merge-train test decisions, driven by a stub suite and builder. */
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error — plain .mjs module without declarations
import { testTrain } from './merge-train-test.mjs';

const batch = {
  repo: 'hadron-memory/hadron-server', base: 'a'.repeat(40), head: 'b'.repeat(40),
  worktree: '/disk/train', historical: false,
  merged: Array.from({ length: 6 }, (_, i) => ({ number: i + 1, head: String(i + 1).repeat(40), ref: `w/p${i + 1}`, commit: 'c'.repeat(40) })),
  dropped: [],
};
const ok = { status: 'PASS', failures: [] };
const red = { status: 'FAIL', failures: [{ file: 'src/problem.test.ts', tests: ['breaks'] }] };

describe('#5905 train test', () => {
  it('records a passing batch with its tested head and wall time', async () => {
    const runSuite = vi.fn().mockResolvedValue(ok);
    const result = await testTrain(batch, { runSuite, rebuild: vi.fn(), now: vi.fn().mockReturnValueOnce(1000).mockReturnValue(4500) });
    expect(result).toMatchObject({ version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head, suite: 'PASS', wallSeconds: 3.5, historical: false, flaky: [] });
    expect(runSuite).toHaveBeenCalledOnce();
  });
  it('reruns only failed files once and keeps a flake when the rerun passes', async () => {
    const runSuite = vi.fn().mockResolvedValueOnce(red).mockResolvedValueOnce(ok);
    const rebuild = vi.fn();
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('PASS');
    expect(result.flaky).toEqual(red.failures);
    expect(runSuite.mock.calls[1][1]).toEqual(['src/problem.test.ts']);
    expect(rebuild).not.toHaveBeenCalled();
  });
  it('rebuilds halves and names the breaking PR in a batch of six', async () => {
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const runSuite = vi.fn(async (b: typeof batch) => b.merged.some(p => p.number === 5) ? red : ok);
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('FAIL');
    expect(result.culprit).toEqual({ number: 5, head: '5'.repeat(40), failures: red.failures });
    expect(rebuild.mock.calls.some((c: unknown[]) => (c[0] as unknown[]).length < 6)).toBe(true);
  });
  it('does not falsely blame one PR for an interaction between halves', async () => {
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const runSuite = vi.fn(async (b: typeof batch) => b.merged.some(p => p.number === 2) && b.merged.some(p => p.number === 5) ? red : ok);
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('FAIL');
    expect(result.culprit).toBeNull();
    expect(result.reason).toMatch(/interaction/i);
  });
  it('never signals processes to stop a suite', async () => {
    const kill = vi.spyOn(process, 'kill');
    try {
      await testTrain(batch, { runSuite: vi.fn().mockResolvedValue(ok), rebuild: vi.fn() });
      expect(kill).not.toHaveBeenCalled();
    } finally { kill.mockRestore(); }
  });
});

describe('#5905 suite runner', () => {
  it('prepares the checkout, sets its own TMPDIR and 12-worker cap, and reruns only failed paths', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const report = { numTotalTests: 1, numFailedTestSuites: 1, numFailedTests: 1, testResults: [{ name: '/disk/train/src/a.test.ts', status: 'failed', assertionResults: [{ status: 'failed', fullName: 'a fails' }] }] };
    const run = vi.fn(async (_command: string, args: string[], options: {report?:string}) => ({ code: 0, report: options.report ? JSON.stringify(report) : undefined }));
    // The test runner returns exit 1 when the JSON reporter reports failures.
    run.mockImplementation(async (_command: string, args: string[], options: {report?:string}) => ({ code: options.report ? 1 : 0, report: options.report ? JSON.stringify(report) : undefined }));
    const result = await runBuiltSuite(batch, null, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    expect(result).toEqual({ status: 'FAIL', failures: [{ file: 'src/a.test.ts', tests: ['a fails'] }] });
    expect(run.mock.calls.map((c: unknown[]) => c[1])).toEqual([
      ['install', '--frozen-lockfile'], ['prisma', 'generate'], ['tsc', '--noEmit'],
      ['vitest', 'run', '--reporter=json', '--outputFile', '/disk/tmp/report.json'],
    ]);
    expect(run.mock.calls.every((c: unknown[]) => (c[2] as {env: Record<string,string>}).env.HADRON_TEST_MAX_WORKERS === '12' && (c[2] as {env: Record<string,string>}).env.TMPDIR === '/disk/tmp')).toBe(true);
    run.mockClear();
    await runBuiltSuite(batch, ['src/a.test.ts'], { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    expect(run.mock.calls.map((c: unknown[]) => c[1])).toEqual([['vitest', 'run', '--reporter=json', '--outputFile', '/disk/tmp/report.json', 'src/a.test.ts']]);
  });
  it('fails closed if a runner fails before a trustworthy report', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const run = vi.fn().mockResolvedValue({ code: 1 });
    const result = await runBuiltSuite(batch, null, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    expect(result.status).toBe('ERROR');
    expect(run).toHaveBeenCalledOnce();
  });
});

describe('#5905 failure attribution', () => {
  it('does not blame a PR when the failure already exists on the base', async () => {
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const result = await testTrain(batch, { runSuite: vi.fn().mockResolvedValue(red), rebuild });
    expect(result.suite).toBe('FAIL');
    expect(result.culprit).toBeNull();
    expect(result.reason).toMatch(/base/);
  });
  it('preserves persistent test names when another failure in the same file flakes', async () => {
    const first = { status: 'FAIL', failures: [{ file: 'src/problem.test.ts', tests: ['breaks', 'flakes'] }] };
    const runSuite = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(red).mockResolvedValue(ok);
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.failures).toEqual(red.failures);
    expect(result.flaky).toEqual([{ file: 'src/problem.test.ts', tests: ['flakes'] }]);
  });
  it('rejects a failed suite with no identified failing files', async () => {
    const result = await testTrain(batch, { runSuite: vi.fn().mockResolvedValue({ status: 'FAIL', failures: [] }), rebuild: vi.fn() });
    expect(result.suite).toBe('ERROR');
    expect(result.reason).toMatch(/failing files/);
  });
});

describe('#5905 result recording', () => {
  it('writes the result only after the tested head is checked before and after the suite', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runRecordedTrain } = await import('./merge-train-test.mjs');
    const verify = vi.fn().mockResolvedValue(true);
    const write = vi.fn();
    const result = await runRecordedTrain(batch, { verify, write, runSuite: vi.fn().mockResolvedValue(ok), rebuild: vi.fn() });
    expect(result.suite).toBe('PASS');
    expect(verify).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith(result);
  });
  it('cannot leave a PASS result when the worktree head changed while testing', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runRecordedTrain } = await import('./merge-train-test.mjs');
    const verify = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const write = vi.fn();
    const result = await runRecordedTrain(batch, { verify, write, runSuite: vi.fn().mockResolvedValue(ok), rebuild: vi.fn() });
    expect(result.suite).toBe('ERROR');
    expect(write.mock.calls[0][0].suite).toBe('ERROR');
  });
});

describe('#5905 built-worktree safety', () => {
  it('refuses a dirty or moved build and records no passing result', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { verifyBuiltHead } = await import('./merge-train-test.mjs');
    const run = vi.fn().mockReturnValueOnce({ code: 0, stdout: `${batch.head}\n` }).mockReturnValueOnce({ code: 0, stdout: ' M src/file.ts\n' });
    expect(await verifyBuiltHead(batch, run)).toBe(false);
    expect(run.mock.calls[0][1]).toEqual(['-C', batch.worktree, 'rev-parse', 'HEAD']);
    const moved = vi.fn().mockReturnValue({ code: 0, stdout: `${'d'.repeat(40)}\n` });
    expect(await verifyBuiltHead(batch, moved)).toBe(false);
  });
});

describe('#5905 owned command runner', () => {
  it('discards stale reports and never signals another process', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    // @ts-expect-error — plain .mjs module without declarations
    const { execSuiteCommand } = await import('./merge-train-test.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'mt5905-'));
    const report = join(dir, 'report.json');
    const kill = vi.spyOn(process, 'kill');
    try {
      writeFileSync(report, '{"stale":true}');
      const answer = execSuiteCommand(process.execPath, ['-e', 'process.exit(0)'], { cwd: dir, env: process.env, report });
      expect(answer.code).toBe(0);
      expect(answer.report).toBeUndefined();
      expect(kill).not.toHaveBeenCalled();
    } finally { kill.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('#5905 report integrity', () => {
  it('does not call an absent rerun file a passing flake', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const report = { numTotalTests: 1, numFailedTests: 0, numFailedTestSuites: 0, testResults: [{ name: '/disk/train/src/other.test.ts', status: 'passed', assertionResults: [] }] };
    const run = vi.fn().mockResolvedValue({ code: 0, report: JSON.stringify(report) });
    const result = await runBuiltSuite(batch, ['src/missing.test.ts'], { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    expect(result.status).toBe('ERROR');
  });
});

describe('#5905 diagnostic rebuilds', () => {
  it('uses the pinned original base and heads, including an empty baseline', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { makeDiagnosticRebuilder } = await import('./merge-train-test.mjs');
    const build = vi.fn((_run: unknown, opts: {prs: unknown[]}) => ({ ...batch, diagnostic: true, merged: opts.prs, dropped: [] }));
    const rebuild = makeDiagnosticRebuilder({ build, run: vi.fn(), repoDir: '/repo', tmpdir: '/disk/tmp', operator: 'Maren' });
    const subset = batch.merged.slice(2, 4);
    await rebuild(subset, batch);
    expect(build.mock.calls[0][1]).toMatchObject({ repo: batch.repo, base: batch.base, diagnostic: true, operator: 'Maren', prs: subset.map(({ number, head }) => ({ number, head })) });
    await rebuild([], batch);
    expect((build.mock.calls[1][1] as {prs:unknown[]}).prs).toEqual([]);
  });
  it('fails closed if a pinned PR was dropped or a result is not diagnostic', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { makeDiagnosticRebuilder } = await import('./merge-train-test.mjs');
    const build = vi.fn(() => ({ ...batch, diagnostic: true, merged: [], dropped: [{ number: 1 }] }));
    const rebuild = makeDiagnosticRebuilder({ build, run: vi.fn(), repoDir: '/repo', tmpdir: '/disk/tmp', operator: 'Maren' });
    await expect(rebuild(batch.merged.slice(0, 1), batch)).rejects.toThrow(/dropped|mismatch/i);
  });
});
