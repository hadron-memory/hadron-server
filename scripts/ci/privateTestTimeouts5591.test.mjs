// #5591 (gate CHECKED T1 by Xan, amended by Marco's ruling, chat #159811): the private mirror's hosted Unit Tests raise vitest's DEFAULT per-test
// and per-hook timeouts and run 2 forks instead of 3, and the public run is unchanged. No Actions run and no test database: the pins read the real
// test.yml, run the step's real command line through bash with a stand-in for the watchdog, and run the real vitest
// binary on a throwaway fixture with the exact arguments the private run gets.
//
// Pins:
//   1. the value is keyed on the repository being private and is EMPTY otherwise, so a public run gets no argument;
//   2. the command line: with the public (empty) value the watchdog gets exactly the pre-#5591 arguments; with the
//      private value it gets those plus the two timeout arguments, and nothing else changes;
//   3. the arguments take effect in vitest: a test's timeout reads 30000 with them, and a hook that runs past
//      vitest's 10 s default passes with them and times out without them (the control). Each inner vitest runs in
//      its own process group under a deadline that kills the whole group, so a hung inner run fails this test
//      instead of blocking until the CI watchdog.
//   4. (Marco's ruling, chat #159811) the fork count is 2 on a private run and stays 3 on a public one.
import { test, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const vitestBin = join(repo, 'node_modules', '.bin', 'vitest');
const PRIVATE_ARGS = '--testTimeout=30000 --hookTimeout=60000';

const step = () => {
  const wf = parse(readFileSync(join(repo, '.github/workflows/test.yml'), 'utf8'));
  const s = wf.jobs['test-shard'].steps.find((x) => typeof x.name === 'string' && x.name.startsWith('Run vitest suite'));
  expect(s, 'the Run vitest suite step').toBeTruthy();
  return s;
};

test('1. the timeout arguments are set only when the repository is private, and are empty otherwise', () => {
  const value = String(step().env.VITEST_TIMEOUT_ARGS);
  // GitHub's `a && b || c`: b when a is true (b is a non-empty string), c otherwise. c is the empty string.
  expect(value).toBe(`\${{ github.event.repository.private && '${PRIVATE_ARGS}' || '' }}`);
  // Only the two defaults, raised: no other vitest option rides on the private value.
  expect(PRIVATE_ARGS.split(' ')).toEqual(['--testTimeout=30000', '--hookTimeout=60000']);
});

test('2. the public command line is the pre-#5591 one; the private one adds exactly the two arguments', () => {
  const run = step().run.split('\n').filter((l) => l.trim() !== '');
  const last = run[run.length - 1];
  expect(last).toBe('scripts/ci/vitest-watchdog.sh -- pnpm test --shard=${{ matrix.shard }}/${{ env.SHARD_TOTAL }} $VITEST_TIMEOUT_ARGS');
  // Stand in for the watchdog (print its arguments, one per line) and fill in the two expressions.
  const line = last
    .replace('scripts/ci/vitest-watchdog.sh', 'printf "%s\\n"')
    .replace('${{ matrix.shard }}', '3')
    .replace('${{ env.SHARD_TOTAL }}', '12');
  const argv = (value) => {
    const r = spawnSync('bash', ['-ec', line], {
      env: { PATH: process.env.PATH, VITEST_TIMEOUT_ARGS: value }, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
    });
    expect(r.error, 'bash did not finish in time').toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    // Drop only printf's final newline: an extra EMPTY argument (a quoted empty expansion) must still show as ''.
    expect(r.stdout.endsWith('\n')).toBe(true);
    return r.stdout.slice(0, -1).split('\n');
  };
  const before = ['--', 'pnpm', 'test', '--shard=3/12'];
  expect(argv('')).toEqual(before);
  expect(argv(PRIVATE_ARGS)).toEqual([...before, '--testTimeout=30000', '--hookTimeout=60000']);
});

// One inner vitest run, in its own process group, killed as a group at the deadline (its forks too, so none can keep
// the output pipes open). Resolves with the exit status and output; a run that hits the deadline resolves with
// timedOut set, which the caller asserts on.
const INNER_DEADLINE_MS = 50_000;
const runInner = (args, dir, env) => new Promise((resolve, reject) => {
  const child = spawn(vitestBin, ['run', '--root', dir, ...args], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let timedOut = false;
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group already exited */ }
  }, INNER_DEADLINE_MS);
  child.on('error', (e) => { clearTimeout(timer); reject(e); });
  child.on('close', (status) => { clearTimeout(timer); resolve({ status, output, timedOut }); });
});

test('3. vitest applies the private arguments to the test and hook defaults (with the default as control)', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timeouts5591-'));
  try {
    writeFileSync(join(dir, 'vitest.config.mjs'), 'export default {};\n');
    writeFileSync(join(dir, 'fixture.test.mjs'), [
      "import { beforeAll, test } from 'vitest';",
      "import { writeFileSync } from 'node:fs';",
      // Just past vitest's 10 s hook default.
      'beforeAll(() => new Promise((r) => setTimeout(r, 10_500)));',
      "test('t', (ctx) => { writeFileSync(process.env.TIMEOUT_OUT, String(ctx.task.timeout)); });",
      '',
    ].join('\n'));
    const out = join(dir, 'timeout.txt');
    const env = { ...process.env, TIMEOUT_OUT: out, CI: '1' };
    const withArgs = await runInner(PRIVATE_ARGS.split(' '), dir, env);
    expect(withArgs.timedOut, 'the inner run with the private arguments hung').toBe(false);
    expect(withArgs.status, withArgs.output).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('30000');
    rmSync(out);
    const control = await runInner([], dir, env);
    expect(control.timedOut, 'the control run hung').toBe(false);
    expect(control.status).not.toBe(0);
    expect(control.output).toMatch(/Hook timed out in 10000ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4. the fork count is 2 when the repository is private and stays 3 otherwise', () => {
  // `a && '2' || '3'`: '2' is a non-empty string, so a private run gets 2 and every other run 3, as before #5591.
  expect(String(step().env.HADRON_TEST_MAX_WORKERS)).toBe("${{ github.event.repository.private && '2' || '3' }}");
});
