/** Test/bisect decisions for #5905. Side effects are injected: a suite runs on a built worktree, and rebuild creates a fresh subset on the same base. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const UNHANDLED_REPORTER = fileURLToPath(new URL('./merge-train-unhandled-reporter.mjs', import.meta.url));

/** A command owns only its direct child and never signals any other process. */
export function execSuiteCommand(command, args, { cwd, env, report, unhandledReportPath }) {
  // Do not accept a report or sidecar left by an earlier invocation. A cleanup failure (permissions, a directory at the
  // path) is a structured runner error, not an exception, and nothing runs after it (#6011 blind F1).
  for (const path of [report, unhandledReportPath]) {
    if (!path) continue;
    try { rmSync(path, { force: true }); }
    catch (e) { return { code: 1, cleanupError: `cannot clear ${path}: ${e instanceof Error ? e.message : String(e)}`, stderr: '' }; }
  }
  const child = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  let contents;
  if (report) {
    try { contents = readFileSync(report, 'utf8'); } catch { /* missing reports fail closed */ }
  }
  let unhandledReport;
  if (unhandledReportPath) {
    try { unhandledReport = readFileSync(unhandledReportPath, 'utf8'); } catch { /* a missing file fails closed */ }
  }
  // An exit status of null (signal, spawn error) is passed on as null: it is unknown, never a test failure's exit 1.
  return { code: child.status, signal: child.signal ?? undefined, report: contents, unhandledReport, stderr: child.stderr ?? '', error: child.error?.message };
}

const wellFormedFailure = (f) => f && typeof f === 'object' && (f.tests === undefined || (Array.isArray(f.tests) && f.tests.every((t) => typeof t === 'string')));
/** A report is consistent: a PASS lists no failure, and every failure record is an object whose tests, if any, are strings. */
const valid = (r) => r && ['PASS', 'FAIL', 'ERROR'].includes(r.status) && Array.isArray(r.failures) &&
  r.failures.every(wellFormedFailure) && (r.status !== 'PASS' || r.failures.length === 0);
const namesFiles = (failures) => failures.length > 0 && failures.every((f) => typeof f.file === 'string' && f.file);
/**
 * The rerun must say what it ran: exactly one record per file, each with a tests array (empty for a collection
 * failure), and a record for every requested file. Extra files are allowed (a reporter may list more); skipped and
 * pending tests are left out of `tests` by runBuiltSuite, so only tests that ran count as executed.
 */
const hasRerunCoverage = (executed, requested) => Array.isArray(executed) &&
  executed.every((x) => x && typeof x.file === 'string' && x.file && Array.isArray(x.tests) && x.tests.every((t) => typeof t === 'string')) &&
  new Set(executed.map((x) => x.file)).size === executed.length &&
  requested.every((file) => executed.some((x) => x.file === file));
/** What `a` fails that `b` does not (per test, or per file for a collection failure). */
const withoutFailures = (a, b) => a.flatMap((f) => {
  const other = b.find((x) => x.file === f.file);
  if (!other) return [f];
  if (!(f.tests ?? []).length) return (other.tests ?? []).length ? [f] : [];
  const tests = f.tests.filter((name) => !(other.tests ?? []).includes(name));
  return tests.length ? [{ file: f.file, tests }] : [];
});
const sameFailures = (a, b) => {
  return a.flatMap((f) => {
    const other = b.find((x) => x.file === f.file);
    if (!other) return [];
    const names = (f.tests ?? []).filter((name) => (other.tests ?? []).includes(name));
    if (names.length) return [{ file: f.file, tests: names }];
    return !(f.tests ?? []).length && !(other.tests ?? []).length ? [{ file: f.file, tests: [] }] : [];
  });
};

/**
 * Run a suite; rerun the failing files once. A failure that disappears is a flake; an unreadable or
 * changed failure is an error, never a green result. `rebuild` must recreate the given pinned PRs
 * from batch.base, and reject dropped or moved PRs. It must also accept [] to test the base alone.
 * Nothing here signals processes: the suite runner owns and waits for its own children.
 */
export async function testTrain(batch, { runSuite, rebuild, now = () => performance.now() }) {
  const started = now();
  const result = {
    version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head,
    suite: 'ERROR', wallSeconds: 0, historical: batch.historical, diagnostic: batch.diagnostic === true,
    prs: batch.merged.map(({ number, head }) => ({ number, head })), dropped: batch.dropped,
    failures: [], flaky: [], culprit: null, reason: null,
  };
  const finish = () => { result.wallSeconds = (now() - started) / 1000; return result; };
  const evaluate = async (b) => {
    const first = await runSuite(b, null);
    if (!valid(first)) return { status: 'ERROR', reason: 'suite returned an unreadable result' };
    if (first.status !== 'FAIL') return first;
    if (!namesFiles(first.failures)) {
      return { status: 'ERROR', reason: 'failed suite did not identify failing files' };
    }
    const rerun = await runSuite(b, [...new Set(first.failures.map((f) => f.file))]);
    if (!valid(rerun) || rerun.status === 'ERROR') return { status: 'ERROR', reason: 'failure rerun did not complete' };
    if (rerun.status === 'FAIL' && !namesFiles(rerun.failures)) return { status: 'ERROR', reason: 'failure rerun did not identify failing files' };
    const requested = [...new Set(first.failures.map((f) => f.file))];
    if (!hasRerunCoverage(rerun.executed, requested)) return { status: 'ERROR', reason: 'rerun report of executed tests is missing or malformed' };
    if (first.failures.some((f) => {
      const ran = rerun.executed.find((x) => x.file === f.file);
      const fileFailedAgain = rerun.failures.some((x) => x.file === f.file && !(x.tests ?? []).length);
      return (!(f.tests ?? []).length && !ran.tests.length && !fileFailedAgain) || (f.tests ?? []).some((name) => ran.tests.filter((x) => x === name).length !== 1);
    })) return { status: 'ERROR', reason: 'rerun did not run every originally failing test' };
    if (rerun.status === 'PASS') {
      return { status: 'PASS', flaky: first.failures };
    }
    const persistent = sameFailures(first.failures, rerun.failures);
    if (!persistent.length) return { status: 'ERROR', reason: 'rerun failed with different tests' };
    const rerunKnown = sameFailures(rerun.failures, first.failures);
    const signature = (fs) => fs.flatMap((f) => (f.tests?.length ? f.tests.map((t) => `${f.file}\0${t}`) : [`${f.file}\0`])).sort();
    if (JSON.stringify(signature(rerunKnown)) !== JSON.stringify(signature(rerun.failures))) {
      return { status: 'ERROR', reason: 'rerun introduced different failures' };
    }
    const flaky = first.failures.flatMap((f) => {
      const current = persistent.find((x) => x.file === f.file);
      if (!current) return [f];
      const tests = (f.tests ?? []).filter((name) => !(current.tests ?? []).includes(name));
      return tests.length ? [{ file: f.file, tests }] : [];
    });
    return { status: 'FAIL', failures: persistent, flaky };
  };
  try {
    const initial = await evaluate(batch);
    if (initial.status === 'ERROR') { result.reason = initial.reason ?? 'suite failed to run'; return finish(); }
    result.flaky = initial.flaky ?? [];
    if (initial.status === 'PASS') { result.suite = 'PASS'; return finish(); }
    result.suite = 'FAIL';
    result.failures = initial.failures;
    // The base is judged first: what it fails, reliably or intermittently, is not a PR's failure and must not steer the search.
    const baseline = await evaluate(await rebuild([], batch));
    if (baseline.status === 'ERROR') { result.suite = 'ERROR'; result.reason = baseline.reason ?? 'base suite failed to run'; return finish(); }
    const notOnBase = withoutFailures(initial.failures, baseline.status === 'FAIL' ? baseline.failures : []);
    const target = withoutFailures(notOnBase, baseline.flaky ?? []);
    if (!target.length) {
      result.reason = notOnBase.length
        ? 'The original failure is flaky on the base, so no PR can be blamed'
        : 'The original failure also reproduces on the base';
      return finish();
    }
    let candidates = batch.merged;
    let reproducedFailures = target; // the part of the batch failure the selected subset reproduces
    while (candidates.length > 1) {
      const middle = Math.ceil(candidates.length / 2);
      let reproduced = null;
      for (const half of [candidates.slice(0, middle), candidates.slice(middle)]) {
        const built = await rebuild(half, batch);
        const outcome = await evaluate(built);
        if (outcome.status === 'ERROR') { result.suite = 'ERROR'; result.reason = outcome.reason ?? 'bisect suite failed to run'; return finish(); }
        if (outcome.status === 'FAIL' && sameFailures(target, outcome.failures).length) { reproduced = half; reproducedFailures = sameFailures(target, outcome.failures); break; }
      }
      if (!reproduced) { result.reason = 'No half reproduced the original failure: possible interaction or flake'; return finish(); }
      candidates = reproduced;
    }
    if (candidates.length === 1) result.culprit = { number: candidates[0].number, head: candidates[0].head, failures: reproducedFailures };
    else result.reason = 'No PR in the batch';
    return finish();
  } catch (e) {
    result.suite = 'ERROR';
    result.reason = e instanceof Error ? e.message : String(e);
    return finish();
  }
}

/** Execute the repository's preparation and Vitest command through an injectable, child-owned runner. */
export async function runBuiltSuite(batch, files, { run, tmpdir, reportPath, workers = 12, useTestSlot = false }) {
  // Match vitest.config.ts: a fresh worktree has no .env, and Prisma's config requires DATABASE_URL even for generate.
  if (!Number.isInteger(workers) || workers < 1 || workers > 12 || (useTestSlot && workers > 4)) {
    return { status: 'ERROR', failures: [], reason: 'workers must be 1–12, or 1–4 with test-slot' };
  }
  // HADRON_TEST_SLOW=1: the train is a merge gate, so its whole-suite run includes the slow tests a plain local
  // `pnpm test` leaves out (src/test/slowTests.ts), and the failing-file rerun runs in the same mode as the suite.
  const unhandledPath = `${reportPath}.unhandled`;
  const env = { ...process.env, HADRON_TRAIN_UNHANDLED_FILE: unhandledPath, DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://holger@localhost:5432/hadron_test', TMPDIR: tmpdir, HADRON_TEST_PARALLEL: '1', HADRON_TEST_MAX_WORKERS: String(workers), HADRON_TEST_SLOW: '1' };
  const opts = { cwd: batch.worktree, env };
  if (files === null) {
    for (const [command, args] of [
      ['pnpm', ['install', '--frozen-lockfile']],
      ['pnpm', ['prisma', 'generate']],
      ['tsc-slot', ['run', '--', 'pnpm', 'tsc', '--noEmit']],
    ]) {
      // The server typecheck exceeds Node's default heap on this host; the slot still bounds concurrency.
      const stepOpts = command === 'tsc-slot' ? { ...opts, env: { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, '--max-old-space-size=8192'].filter(Boolean).join(' ') } } : opts;
      const r = await run(command, args, stepOpts);
      if (r.code !== 0) return { status: 'ERROR', failures: [], reason: `${command} ${args[0]} failed` };
    }
  }
  if (files && (!Array.isArray(files) || files.some((p) => typeof p !== 'string' || !p || p.startsWith('-') || p.startsWith('/') || p.split('/').includes('..')))) {
    return { status: 'ERROR', failures: [], reason: 'unsafe failing-file path' };
  }
  const args = ['vitest', 'run', '--reporter=json', `--reporter=${UNHANDLED_REPORTER}`, '--outputFile', reportPath, ...(files ?? [])];
  const r = useTestSlot
    ? await run('test-slot', ['run', '--', 'pnpm', ...args], { ...opts, report: reportPath, unhandledReportPath: unhandledPath })
    : await run('pnpm', args, { ...opts, report: reportPath, unhandledReportPath: unhandledPath });
  if (!Number.isInteger(r.code)) {
    const why = [r.signal && `signal ${r.signal}`, r.error && `error: ${r.error}`].filter(Boolean).join(', ');
    return { status: 'ERROR', failures: [], reason: `suite command exit status unknown${why ? ` (${why})` : ''}` };
  }
  if (useTestSlot && r.code === 75 && !r.report) {
    return { status: 'ERROR', failures: [], reason: 'test-slot timed out; no suite ran' };
  }
  if (typeof r.cleanupError === 'string') return { status: 'ERROR', failures: [], reason: r.cleanupError };
  let report;
  try { report = JSON.parse(r.report); } catch { return { status: 'ERROR', failures: [], reason: 'missing or malformed Vitest report' }; }
  if (!Array.isArray(report.testResults) || !Number.isInteger(report.numTotalTests) || !Number.isInteger(report.numFailedTests) || !Number.isInteger(report.numFailedTestSuites)) {
    return { status: 'ERROR', failures: [], reason: 'incomplete Vitest report' };
  }
  // Vitest's JSON report cannot tell an unhandled error from an assertion failure (#6011), so the side reporter's count
  // decides: anything but a readable zero is an error, and a first-run unhandled error is never rerun into a flake.
  let unhandled;
  try { unhandled = JSON.parse(r.unhandledReport); } catch { /* handled below */ }
  if (unhandled?.version !== 1 || !Number.isSafeInteger(unhandled.unhandledErrors) || unhandled.unhandledErrors < 0) {
    return { status: 'ERROR', failures: [], reason: 'Vitest unhandled-error record missing or unreadable' };
  }
  if (unhandled.unhandledErrors > 0) {
    return { status: 'ERROR', failures: [], reason: `Vitest reported ${unhandled.unhandledErrors} unhandled error(s)` };
  }
  const prefix = `${batch.worktree.replace(/\/$/, '')}/`;
  if (files && files.some((path) => !report.testResults.some((entry) => entry.name === `${prefix}${path}`))) {
    return { status: 'ERROR', failures: [], reason: 'rerun report omitted a requested file' };
  }
  if (report.numTotalTests === 0 && report.numFailedTestSuites === 0) return { status: 'ERROR', failures: [], reason: 'Vitest ran no tests' };
  const executed = files ? report.testResults.map((file) => ({
      file: file.name?.startsWith(prefix) ? file.name.slice(prefix.length) : '',
      tests: (file.assertionResults ?? []).filter((t) => t.status === 'passed' || t.status === 'failed').map((t) => t.fullName).filter((t) => typeof t === 'string'),
    })) : undefined;
  if (r.code === 0 && report.numFailedTests === 0 && report.numFailedTestSuites === 0) {
    return { status: 'PASS', failures: [], ...(executed ? { executed } : {}) };
  }
  if (r.code === 0 || (report.numFailedTests === 0 && report.numFailedTestSuites === 0)) {
    return { status: 'ERROR', failures: [], reason: 'Vitest exit and report disagree' };
  }
  const failures = [];
  for (const file of report.testResults) {
    if (file.status !== 'failed') continue;
    if (typeof file.name !== 'string' || !file.name.startsWith(prefix)) return { status: 'ERROR', failures: [], reason: 'failed file is outside the worktree' };
    const relative = file.name.slice(prefix.length);
    if (!relative || relative.startsWith('-') || relative.split('/').includes('..')) return { status: 'ERROR', failures: [], reason: 'unsafe failed file' };
    const assertions = file.assertionResults ?? [];
    const failed = assertions.filter((t) => t.status === 'failed');
    if (failed.some((t) => typeof t.fullName !== 'string' || !t.fullName || assertions.filter((x) => x.fullName === t.fullName).length !== 1)) {
      return { status: 'ERROR', failures: [], reason: 'failed test identity is missing or ambiguous' };
    }
    const tests = failed.map((t) => t.fullName);
    failures.push({ file: relative, tests });
  }
  if (!failures.length) return { status: 'ERROR', failures: [], reason: 'failed report names no files' };
  return { status: 'FAIL', failures, ...(executed ? { executed } : {}) };
}

/** A result is usable only if the checkout still names the tested tree after every run. */
export async function runRecordedTrain(batch, { verify, write, runSuite, rebuild, now }) {
  // Invalidate a previous PASS before starting: an interrupted run must never leave it usable.
  await write({ version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head,
    historical: batch.historical, diagnostic: batch.diagnostic === true, suite: 'ERROR', reason: 'test in progress' });
  const checkedSuite = async (b, files) => {
    if (!await verify(b)) throw new Error('worktree differs from the built head before testing');
    const result = await runSuite(b, files);
    if (!await verify(b)) throw new Error('worktree differs from the built head after testing');
    return result;
  };
  const result = await testTrain(batch, { runSuite: checkedSuite, rebuild, ...(now ? { now } : {}) });
  await write(result);
  return result;
}

/** A test result must be tied to the exact built commit and an unmodified tracked tree. */
export async function verifyBuiltHead(batch, run) {
  if (!batch || typeof batch.worktree !== 'string' || !/^[0-9a-f]{40}$/.test(batch.head ?? '')) return false;
  const head = await run('git', ['-C', batch.worktree, 'rev-parse', 'HEAD']);
  if (head.code !== 0 || head.stdout?.trim() !== batch.head) return false;
  const status = await run('git', ['-C', batch.worktree, 'status', '--porcelain', '--untracked-files=normal']);
  return status.code === 0 && status.stdout === '';
}

/** Rebuild pinned subsets on the original base; these diagnostic trees are never pushable. */
export function makeDiagnosticRebuilder({ build, run, repoDir, tmpdir, operator }) {
  return async (subset, original) => {
    const pinned = new Map(original.merged.map((p) => [p.number, p.head]));
    const seen = new Set();
    const prs = subset.map(({ number, head }) => {
      if (seen.has(number) || pinned.get(number) !== head) throw new Error('diagnostic subset is not the original pinned batch');
      seen.add(number);
      return { number, head };
    });
    const rebuilt = await build(run, { repo: original.repo, repoDir, tmpdir, base: original.base, prs, operator, historical: original.historical, diagnostic: true });
    if (!rebuilt?.diagnostic || rebuilt.base !== original.base || rebuilt.repo !== original.repo || !Array.isArray(rebuilt.dropped) || rebuilt.dropped.length ||
        !Array.isArray(rebuilt.merged) || rebuilt.merged.length !== prs.length || rebuilt.merged.some((p, i) => p.number !== prs[i].number || p.head !== prs[i].head)) {
      throw new Error('diagnostic rebuild dropped or mismatched a pinned PR, base or mode');
    }
    return rebuilt;
  };
}

export const TEST_STATE_FILE = 'merge-train-test.json';

/** Write the result in one rename so a reader never sees a partial JSON document. */
export function writeTestState(gitDir, state) {
  const target = join(gitDir, TEST_STATE_FILE);
  const temporary = join(gitDir, `.${TEST_STATE_FILE}.${randomUUID()}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, target);
  } finally { rmSync(temporary, { force: true }); }
}

/** The CLI accepts only a build receipt stored in the worktree's own git directory. */
export function readBuildState(worktree, run, stateFile = 'merge-train-build.json') {
  if (!isAbsolute(worktree)) throw new Error('test needs an absolute worktree path');
  const gitDir = run('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir']);
  if (gitDir.code !== 0 || !isAbsolute(gitDir.stdout?.trim() ?? '')) throw new Error('cannot find the worktree git directory');
  const dir = gitDir.stdout.trim();
  let state;
  try { state = JSON.parse(readFileSync(join(dir, stateFile), 'utf8')); }
  catch { throw new Error('cannot read the build receipt from the worktree git directory'); }
  if (typeof state.repo !== 'string' || !/^[0-9a-f]{40}$/.test(state.base ?? '') || !/^[0-9a-f]{40}$/.test(state.head ?? '') ||
      typeof state.worktree !== 'string' || typeof state.historical !== 'boolean' ||
      typeof state.diagnostic !== 'boolean' || !Array.isArray(state.merged) || !Array.isArray(state.dropped) ||
      state.merged.some((p) => !Number.isSafeInteger(p.number) || p.number < 1 || !/^[0-9a-f]{40}$/.test(p.head ?? ''))) {
    throw new Error('build receipt is incomplete or invalid');
  }
  if ((!state.diagnostic && state.merged.length === 0) || new Set(state.merged.map((p) => p.number)).size !== state.merged.length) {
    throw new Error('build receipt has no PRs or contains duplicates');
  }
  if (realpathSync(worktree) !== realpathSync(state.worktree)) throw new Error('build receipt names another worktree');
  return { state, gitDir: dir };
}

/** CLI integration: no push, no credentials of its own, and no signalling of unrelated processes. */
export async function testCommand({ worktree, operator, tmpdir, train, workers = 12, useTestSlot = false, out = console.log, err = console.error, commandRunner = execSuiteCommand }) {
  let dir;
  let ownedLock;
  const diagnostics = [];
  try {
    const { state, gitDir } = readBuildState(worktree, train.spawnRunner, train.BUILD_STATE_FILE);
    const lock = join(gitDir, 'merge-train-test.lock');
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (e) {
      if (e?.code === 'EEXIST') throw new Error('test is already running or its lock needs operator inspection');
      throw e;
    }
    ownedLock = lock;
    writeTestState(gitDir, { version: 1, repo: state.repo, baseMain: state.base, batchHead: state.head,
      historical: state.historical, diagnostic: state.diagnostic === true, suite: 'ERROR', reason: 'test setup in progress' });
    train.checkTmpdir(tmpdir);
    if (!Number.isInteger(workers) || workers < 1 || workers > 12 || (useTestSlot && workers > 4)) throw new Error('workers must be 1–12, or 1–4 with test-slot');
    if (!state.historical && !operator) throw new Error('live test requires --operator');
    const reportDir = mkdtempSync(join(tmpdir, 'mtr-'));
    dir = reportDir;
    const reportPath = join(reportDir, 'vitest.json');
    const verify = async (b) => {
      if (!await verifyBuiltHead(b, train.spawnRunner)) return false;
      if (b.historical) return true;
      for (const p of b.merged) {
        const row = train.list(train.spawnRunner, { repo: b.repo, prs: [p.number], operator })[0];
        if (row?.status !== 'ELIGIBLE' || row.head !== p.head) return false;
      }
      return true;
    };
    const rebuild = makeDiagnosticRebuilder({
      run: train.spawnRunner, repoDir: state.worktree, tmpdir, operator,
      build: (...args) => { const b = train.build(...args); diagnostics.push(b.worktree); return b; },
    });
    const result = await runRecordedTrain(state, {
      verify, rebuild,
      runSuite: (b, files) => runBuiltSuite(b, files, { run: commandRunner, tmpdir, reportPath, workers, useTestSlot }),
      write: (r) => { r.maxWorkers = workers; r.testSlot = useTestSlot; writeTestState(gitDir, r); },
    });
    out(JSON.stringify({ ...result, resultFile: join(gitDir, TEST_STATE_FILE) }, null, 2));
    return result.suite === 'PASS' ? 0 : 1;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    for (const wt of diagnostics) {
      const removed = train.spawnRunner('git', ['-C', worktree, 'worktree', 'remove', '--force', wt]);
      if (removed.code !== 0) err(`could not remove owned diagnostic worktree ${wt}`);
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (ownedLock) rmSync(ownedLock, { recursive: true, force: true });
  }
}

async function cli(argv) {
  let worktree, operator, workers = 12, useTestSlot = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--worktree' && argv[i + 1] && !argv[i + 1].startsWith('--')) worktree = argv[++i];
    else if (argv[i] === '--operator' && argv[i + 1] && !argv[i + 1].startsWith('--')) operator = argv[++i];
    else if (argv[i] === '--workers' && /^[1-9]\d*$/.test(argv[i + 1] ?? '')) workers = Number(argv[++i]);
    else if (argv[i] === '--test-slot') useTestSlot = true;
    else { console.error(`unknown or incomplete argument: ${argv[i]}`); return 2; }
  }
  if (!worktree) { console.error('test requires --worktree <absolute path>'); return 2; }
  const train = await import('./merge-train.mjs');
  return testCommand({ worktree, operator, workers, useTestSlot, tmpdir: process.env.TMPDIR, train });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await cli(process.argv.slice(2));
