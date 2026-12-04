/** #5905: deterministic merge-train test decisions, driven by a stub suite and builder. */
import { describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — plain .mjs module without declarations
import { testTrain } from './merge-train-test.mjs';

const batch = {
  repo: 'hadron-memory/hadron-server', base: 'a'.repeat(40), head: 'b'.repeat(40),
  worktree: '/disk/train', historical: false, diagnostic: false,
  merged: Array.from({ length: 6 }, (_, i) => ({ number: i + 1, head: String(i + 1).repeat(40), ref: `w/p${i + 1}`, commit: 'c'.repeat(40) })),
  dropped: [],
};
const CLEAN = JSON.stringify({ version: 1, unhandledErrors: 0 });
const REPORTER = fileURLToPath(new URL('./merge-train-unhandled-reporter.mjs', import.meta.url));
const ok = { status: 'PASS', failures: [], executed: [{ file: 'src/problem.test.ts', tests: ['breaks'] }] };
const red = { status: 'FAIL', failures: [{ file: 'src/problem.test.ts', tests: ['breaks'] }], executed: [{ file: 'src/problem.test.ts', tests: ['breaks'] }] };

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
  it('does not follow a half that fails for a different reason', async () => {
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const unrelated = { status: 'FAIL', failures: [{ file: 'src/other.test.ts', tests: ['unrelated'] }], executed: [{ file: 'src/other.test.ts', tests: ['unrelated'] }] };
    const runSuite = vi.fn(async (b: typeof batch) => {
      const ids = b.merged.map(p => p.number);
      if (ids.length === 6 || (ids.includes(2) && ids.includes(5))) return red;
      return ids.includes(1) ? unrelated : ok;
    });
    const result = await testTrain(batch, { runSuite, rebuild });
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
    const run = vi.fn(async (_command: string, args: string[], options: {report?:string}) => ({ code: 0, report: options.report ? JSON.stringify(report) : undefined, unhandledReport: options.report ? CLEAN : undefined }));
    // The test runner returns exit 1 when the JSON reporter reports failures.
    run.mockImplementation(async (_command: string, args: string[], options: {report?:string}) => ({ code: options.report ? 1 : 0, report: options.report ? JSON.stringify(report) : undefined, unhandledReport: options.report ? CLEAN : undefined }));
    const result = await runBuiltSuite(batch, null, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    expect(result).toEqual({ status: 'FAIL', failures: [{ file: 'src/a.test.ts', tests: ['a fails'] }] });
    expect(run.mock.calls.map((c: unknown[]) => c[1])).toEqual([
      ['install', '--frozen-lockfile'], ['prisma', 'generate'], ['run', '--', 'pnpm', 'tsc', '--noEmit'],
      ['vitest', 'run', '--reporter=json', `--reporter=${REPORTER}`, '--outputFile', '/disk/tmp/report.json'],
    ]);
    expect(run.mock.calls.map((c: unknown[]) => c[0])).toEqual(['pnpm', 'pnpm', 'tsc-slot', 'pnpm']);
    expect((run.mock.calls[2][2] as {env: Record<string,string>}).env.NODE_OPTIONS).toContain('--max-old-space-size=8192');
    expect(run.mock.calls.every((c: unknown[]) => (c[2] as {env: Record<string,string>}).env.HADRON_TEST_MAX_WORKERS === '12' && (c[2] as {env: Record<string,string>}).env.HADRON_TEST_PARALLEL === '1' && (c[2] as {env: Record<string,string>}).env.TMPDIR === '/disk/tmp')).toBe(true);
    // The train is a merge gate: its whole-suite run includes the slow tests a plain local run leaves out
    // (src/test/slowTests.ts), whatever the operator's own environment says.
    expect(run.mock.calls.every((c: unknown[]) => (c[2] as {env: Record<string,string>}).env.HADRON_TEST_SLOW === '1')).toBe(true);
    run.mockClear();
    await runBuiltSuite(batch, ['src/a.test.ts'], { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    expect(run.mock.calls.map((c: unknown[]) => c[1])).toEqual([['vitest', 'run', '--reporter=json', `--reporter=${REPORTER}`, '--outputFile', '/disk/tmp/report.json', 'src/a.test.ts']]);
    expect((run.mock.calls[0][2] as {env: Record<string,string>}).env.HADRON_TEST_SLOW).toBe('1');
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
    const first = { status: 'FAIL', failures: [{ file: 'src/problem.test.ts', tests: ['breaks', 'flakes'] }], executed: [{ file: 'src/problem.test.ts', tests: ['breaks', 'flakes'] }] };
    const runSuite = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce({ ...red, executed: first.executed }).mockResolvedValue(ok);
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
    expect(write).toHaveBeenLastCalledWith(result);
  });
  it('cannot leave a PASS result when the worktree head changed while testing', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runRecordedTrain } = await import('./merge-train-test.mjs');
    const verify = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const write = vi.fn();
    const result = await runRecordedTrain(batch, { verify, write, runSuite: vi.fn().mockResolvedValue(ok), rebuild: vi.fn() });
    expect(result.suite).toBe('ERROR');
    expect(write.mock.calls.at(-1)?.[0].suite).toBe('ERROR');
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
    const run = vi.fn().mockResolvedValue({ code: 0, report: JSON.stringify(report), unhandledReport: CLEAN });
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

describe('#5905 stale pass prevention', () => {
  it('invalidates an older pass before launching any commands', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runRecordedTrain } = await import('./merge-train-test.mjs');
    const events: string[] = [];
    await runRecordedTrain(batch, {
      verify: vi.fn().mockResolvedValue(true), rebuild: vi.fn(),
      write: vi.fn((r: {suite:string}) => { events.push(`write:${r.suite}`); }),
      runSuite: vi.fn(async () => { events.push('suite'); return ok; }),
    });
    expect(events).toEqual(['write:ERROR', 'suite', 'write:PASS']);
  });
});

describe('#5905 command dispatch', () => {
  it('runs test with the explicit worktree and operator and propagates the result code', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const train = await import('./merge-train.mjs');
    const run = vi.fn().mockReturnValue({ code: 1, stdout: '{"suite":"FAIL"}', stderr: '' });
    const out = vi.fn();
    const err = vi.fn();
    expect(train.main(['test', '--worktree', '/disk/train', '--operator', 'Maren'], { run, out, err })).toBe(1);
    expect(run.mock.calls[0][1].slice(1)).toEqual(['--worktree', '/disk/train', '--operator', 'Maren']);
    expect(out).toHaveBeenCalledWith('{"suite":"FAIL"}');
  });
  it('requires a worktree and never accepts a push flag in test', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const train = await import('./merge-train.mjs');
    const io = { run: vi.fn(), out: vi.fn(), err: vi.fn() };
    expect(train.main(['test'], io)).toBe(2);
    expect(train.main(['test', '--worktree', '/disk/train', '--push'], io)).toBe(2);
    expect(io.run).not.toHaveBeenCalled();
  });
});

describe('#5905 command end-to-end with a stub runner', () => {
  it('reads build state, checks pinned readiness and writes a passing result in its git directory', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    // @ts-expect-error — plain .mjs module without declarations
    const { testCommand } = await import('./merge-train-test.mjs');
    const root = mkdtempSync(join(tmpdir(), 'mt5905-'));
    const worktree = join(root, 'worktree'), gitDir = join(root, 'git');
    mkdirSync(worktree); mkdirSync(gitDir);
    const state = { ...batch, worktree, diagnostic: false };
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify(state));
    const git = vi.fn((_cmd: string, args: string[]) => ({ code: 0, stdout: args.includes('--absolute-git-dir') ? `${gitDir}\n` : args.includes('HEAD') ? `${state.head}\n` : '' }));
    const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: git, checkTmpdir: vi.fn(), list: vi.fn((_r:unknown, opts:{prs:number[]}) => [{ status: 'ELIGIBLE', head: state.merged.find(p => p.number === opts.prs[0])?.head }]), build: vi.fn() };
    const report = { numTotalTests: 1, numFailedTests: 0, numFailedTestSuites: 0, testResults: [{ name: `${worktree}/src/a.test.ts`, status: 'passed' }] };
    const commandRunner = vi.fn(async (_c:string, _a:string[], o:{report?:string}) => ({ code: 0, report: o.report ? JSON.stringify(report) : undefined, unhandledReport: o.report ? CLEAN : undefined }));
    const out = vi.fn(), err = vi.fn();
    try {
      expect(await testCommand({ worktree, operator: 'Maren', tmpdir: root, train, commandRunner, out, err })).toBe(0);
      const result = JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8'));
      expect(result).toMatchObject({ suite: 'PASS', batchHead: state.head, baseMain: state.base, diagnostic: false, historical: false });
      expect(commandRunner).toHaveBeenCalledTimes(4);
      expect(train.list).toHaveBeenCalledTimes(12);
      expect(err).not.toHaveBeenCalled();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('#5905 stale pass on setup failure', () => {
  it('invalidates an old PASS even when TMPDIR validation fails', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    // @ts-expect-error — plain .mjs module without declarations
    const { testCommand } = await import('./merge-train-test.mjs');
    const root = mkdtempSync(join(tmpdir(), 'mt5905-'));
    const worktree = join(root, 'worktree'), gitDir = join(root, 'git');
    mkdirSync(worktree); mkdirSync(gitDir);
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify({ ...batch, worktree }));
    writeFileSync(join(gitDir, 'merge-train-test.json'), JSON.stringify({ suite: 'PASS' }));
    const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: vi.fn().mockReturnValue({ code: 0, stdout: `${gitDir}\n` }), checkTmpdir: () => { throw new Error('bad TMPDIR'); } };
    try {
      expect(await testCommand({ worktree, operator: 'Maren', tmpdir: root, train, out: vi.fn(), err: vi.fn() })).toBe(1);
      expect(JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8')).suite).toBe('ERROR');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('#5905 concurrent test protection', () => {
  it('refuses another test without removing a lock it does not own', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    // @ts-expect-error — plain .mjs module without declarations
    const { testCommand } = await import('./merge-train-test.mjs');
    const root = mkdtempSync(join(tmpdir(), 'mt5905-'));
    const worktree = join(root, 'worktree'), gitDir = join(root, 'git');
    mkdirSync(worktree); mkdirSync(gitDir); mkdirSync(join(gitDir, 'merge-train-test.lock'));
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify({ ...batch, worktree }));
    const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: vi.fn().mockReturnValue({ code: 0, stdout: `${gitDir}\n` }), checkTmpdir: vi.fn() };
    const run = vi.fn(), err = vi.fn();
    try {
      expect(await testCommand({ worktree, operator: 'Maren', tmpdir: root, train, commandRunner: run, out: vi.fn(), err })).toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(err).toHaveBeenCalledWith(expect.stringMatching(/already running/i));
      expect(existsSync(join(gitDir, 'merge-train-test.lock'))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('#5905 host-managed worker cap', () => {
  it('uses the requested four workers through test-slot for the suite and focused rerun', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const report = { numTotalTests: 1, numFailedTests: 0, numFailedTestSuites: 0, testResults: [{ name: '/disk/train/src/a.test.ts', status: 'passed' }] };
    const run = vi.fn(async (_c:string, _a:string[], o:{report?:string}) => ({ code: 0, report: o.report ? JSON.stringify(report) : undefined, unhandledReport: o.report ? CLEAN : undefined }));
    await runBuiltSuite(batch, null, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json', workers: 4, useTestSlot: true });
    expect(run.mock.calls.at(-1)?.[0]).toBe('test-slot');
    expect(run.mock.calls.at(-1)?.[1]).toEqual(['run', '--', 'pnpm', 'vitest', 'run', '--reporter=json', `--reporter=${REPORTER}`, '--outputFile', '/disk/tmp/report.json']);
    expect((run.mock.calls.at(-1)?.[2] as {env:Record<string,string>}).env.HADRON_TEST_MAX_WORKERS).toBe('4');
    run.mockClear();
    await runBuiltSuite(batch, ['src/a.test.ts'], { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json', workers: 4, useTestSlot: true });
    expect(run.mock.calls[0][0]).toBe('test-slot');
  });
  it('refuses a request above the slot cap rather than misreporting worker count', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const run = vi.fn();
    const result = await runBuiltSuite(batch, null, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json', workers: 12, useTestSlot: true });
    expect(result.status).toBe('ERROR');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('#5905 rerun coverage', () => {
  it('bisects a repeated file collection failure with no collected tests', async () => {
    const failure = { status: 'FAIL', failures: [{ file: 'src/problem.test.ts', tests: [] }], executed: [{ file: 'src/problem.test.ts', tests: [] }] };
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const runSuite = vi.fn(async (b: typeof batch) => b.merged.some(p => p.number === 5) ? failure : ok);
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.culprit).toEqual({ number: 5, head: '5'.repeat(40), failures: failure.failures });
  });
  it('attributes a real-runner Vitest collection-failure report', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const runSuite = async (b: typeof batch, files: string[] | null) => {
      const failed = b.merged.some(p => p.number === 5);
      const run = async (_c: string, _a: string[], opts: {report?: string}) => ({
        code: opts.report && failed ? 1 : 0,
        unhandledReport: opts.report ? CLEAN : undefined,
        report: opts.report ? JSON.stringify({ numTotalTests: failed ? 0 : 1, numFailedTests: 0, numFailedTestSuites: failed ? 1 : 0,
          testResults: [{ name: '/disk/train/src/problem.test.ts', status: failed ? 'failed' : 'passed', assertionResults: failed ? [] : [{ status: 'passed', fullName: 'recovered' }] }] }) : undefined,
      });
      return runBuiltSuite(b, files, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    };
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.culprit?.number).toBe(5);
  });
  it('does not call a skipped failed test a flake when another test passes', async () => {
    const runSuite = vi.fn().mockResolvedValueOnce(red).mockResolvedValueOnce({ status: 'PASS', failures: [], executed: [{ file: 'src/problem.test.ts', tests: ['different test'] }] });
    const result = await testTrain(batch, { runSuite, rebuild: vi.fn() });
    expect(result.suite).toBe('ERROR');
    expect(result.reason).toMatch(/did not run/i);
  });
});

describe('#5905 diagnostic isolation', () => {
  it('does not expose diagnostic build mode on the operator CLI', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const train = await import('./merge-train.mjs');
    const io = { run: vi.fn(), out: vi.fn(), err: vi.fn() };
    expect(train.main(['build', '1', '--operator', 'Maren', '--diagnostic'], io)).toBe(2);
    expect(io.run).not.toHaveBeenCalled();
  });
});

describe('#5905 suite slot timeout', () => {
  it('reports explicitly when the host slot timed out before the suite ran', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const run = vi.fn().mockResolvedValueOnce({ code: 0 }).mockResolvedValueOnce({ code: 0 }).mockResolvedValueOnce({ code: 0 }).mockResolvedValueOnce({ code: 75 });
    const result = await runBuiltSuite(batch, null, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json', workers: 4, useTestSlot: true });
    expect(result.status).toBe('ERROR');
    expect(result.reason).toMatch(/slot.*no suite ran/i);
  });
});

describe('#5905 ambiguous test identities', () => {
  it('does not attribute a failure when two tests in one file have the same full name', async () => {
    // @ts-expect-error — plain .mjs module without declarations
    const { runBuiltSuite } = await import('./merge-train-test.mjs');
    const report = { numTotalTests: 2, numFailedTests: 1, numFailedTestSuites: 1, testResults: [{ name: '/disk/train/src/a.test.ts', status: 'failed', assertionResults: [{ status: 'passed', fullName: 'same name' }, { status: 'failed', fullName: 'same name' }] }] };
    const run = vi.fn().mockResolvedValue({ code: 1, report: JSON.stringify(report), unhandledReport: CLEAN });
    const result = await runBuiltSuite(batch, ['src/a.test.ts'], { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' });
    expect(result.status).toBe('ERROR');
    expect(result.reason).toMatch(/ambiguous/i);
  });
});
