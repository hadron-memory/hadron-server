/** Test/bisect decisions for #5905. Side effects are injected: a suite runs on a built worktree, and rebuild creates a fresh subset on the same base. */
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';

/** A command owns only its direct child and never signals any other process. */
export function execSuiteCommand(command, args, { cwd, env, report }) {
  if (report) rmSync(report, { force: true }); // do not accept a report left by an earlier invocation
  const child = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  let contents;
  if (report) {
    try { contents = readFileSync(report, 'utf8'); } catch { /* missing reports fail closed */ }
  }
  return { code: child.status ?? 1, report: contents, stderr: child.stderr ?? '', error: child.error?.message };
}

const valid = (r) => r && ['PASS', 'FAIL', 'ERROR'].includes(r.status) && Array.isArray(r.failures);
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
export async function testTrain(batch, { runSuite, rebuild, now = Date.now }) {
  const started = now();
  const result = {
    version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head,
    suite: 'ERROR', wallSeconds: 0, historical: batch.historical,
    prs: batch.merged.map(({ number, head }) => ({ number, head })), dropped: batch.dropped,
    failures: [], flaky: [], culprit: null, reason: null,
  };
  const finish = () => { result.wallSeconds = (now() - started) / 1000; return result; };
  const evaluate = async (b) => {
    const first = await runSuite(b, null);
    if (!valid(first)) return { status: 'ERROR', reason: 'suite returned an unreadable result' };
    if (first.status !== 'FAIL') return first;
    if (!first.failures.length || first.failures.some((f) => typeof f.file !== 'string' || !f.file)) {
      return { status: 'ERROR', reason: 'failed suite did not identify failing files' };
    }
    const rerun = await runSuite(b, [...new Set(first.failures.map((f) => f.file))]);
    if (!valid(rerun) || rerun.status === 'ERROR') return { status: 'ERROR', reason: 'failure rerun did not complete' };
    if (rerun.status === 'PASS') return { status: 'PASS', flaky: first.failures };
    const persistent = sameFailures(first.failures, rerun.failures);
    if (!persistent.length) return { status: 'ERROR', reason: 'rerun failed with different tests' };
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
    const target = initial.failures;
    let candidates = batch.merged;
    while (candidates.length > 1) {
      const middle = Math.ceil(candidates.length / 2);
      let reproduced = null;
      for (const half of [candidates.slice(0, middle), candidates.slice(middle)]) {
        const built = await rebuild(half, batch);
        const outcome = await evaluate(built);
        if (outcome.status === 'ERROR') { result.reason = outcome.reason ?? 'bisect suite failed to run'; return finish(); }
        if (outcome.status === 'FAIL' && sameFailures(target, outcome.failures).length) { reproduced = half; break; }
      }
      if (!reproduced) { result.reason = 'No half reproduced the original failure: possible interaction or flake'; return finish(); }
      candidates = reproduced;
    }
    const baseline = await evaluate(await rebuild([], batch));
    if (baseline.status === 'ERROR') { result.reason = baseline.reason ?? 'base suite failed to run'; return finish(); }
    if (baseline.flaky?.length && sameFailures(target, baseline.flaky).length) {
      result.reason = 'The original failure is flaky on the base, so no PR can be blamed';
      return finish();
    }
    if (baseline.status === 'FAIL' && sameFailures(target, baseline.failures).length) {
      result.reason = 'The original failure also reproduces on the base';
      return finish();
    }
    if (candidates.length === 1) result.culprit = { number: candidates[0].number, head: candidates[0].head, failures: target };
    else result.reason = 'No PR in the batch';
    return finish();
  } catch (e) {
    result.suite = 'ERROR';
    result.reason = e instanceof Error ? e.message : String(e);
    return finish();
  }
}

/** Execute the repository's preparation and Vitest command through an injectable, child-owned runner. */
export async function runBuiltSuite(batch, files, { run, tmpdir, reportPath }) {
  const env = { ...process.env, TMPDIR: tmpdir, HADRON_TEST_MAX_WORKERS: '12' };
  const opts = { cwd: batch.worktree, env };
  if (files === null) {
    for (const args of [['install', '--frozen-lockfile'], ['prisma', 'generate'], ['tsc', '--noEmit']]) {
      const r = await run('pnpm', args, opts);
      if (r.code !== 0) return { status: 'ERROR', failures: [], reason: `pnpm ${args[0]} failed` };
    }
  }
  if (files && (!Array.isArray(files) || files.some((p) => typeof p !== 'string' || !p || p.startsWith('-') || p.startsWith('/') || p.split('/').includes('..')))) {
    return { status: 'ERROR', failures: [], reason: 'unsafe failing-file path' };
  }
  const args = ['vitest', 'run', '--reporter=json', '--outputFile', reportPath, ...(files ?? [])];
  const r = await run('pnpm', args, { ...opts, report: reportPath });
  let report;
  try { report = JSON.parse(r.report); } catch { return { status: 'ERROR', failures: [], reason: 'missing or malformed Vitest report' }; }
  if (!Array.isArray(report.testResults) || !Number.isInteger(report.numTotalTests) || !Number.isInteger(report.numFailedTests) || !Number.isInteger(report.numFailedTestSuites)) {
    return { status: 'ERROR', failures: [], reason: 'incomplete Vitest report' };
  }
  const prefix = `${batch.worktree.replace(/\/$/, '')}/`;
  if (files && files.some((path) => !report.testResults.some((entry) => entry.name === `${prefix}${path}`))) {
    return { status: 'ERROR', failures: [], reason: 'rerun report omitted a requested file' };
  }
  if (report.numTotalTests === 0 && report.numFailedTestSuites === 0) return { status: 'ERROR', failures: [], reason: 'Vitest ran no tests' };
  if (r.code === 0 && report.numFailedTests === 0 && report.numFailedTestSuites === 0) return { status: 'PASS', failures: [] };
  if (r.code === 0 || (report.numFailedTests === 0 && report.numFailedTestSuites === 0)) {
    return { status: 'ERROR', failures: [], reason: 'Vitest exit and report disagree' };
  }
  const failures = [];
  for (const file of report.testResults) {
    if (file.status !== 'failed') continue;
    if (typeof file.name !== 'string' || !file.name.startsWith(prefix)) return { status: 'ERROR', failures: [], reason: 'failed file is outside the worktree' };
    const relative = file.name.slice(prefix.length);
    if (!relative || relative.startsWith('-') || relative.split('/').includes('..')) return { status: 'ERROR', failures: [], reason: 'unsafe failed file' };
    const tests = (file.assertionResults ?? []).filter((t) => t.status === 'failed').map((t) => t.fullName).filter((t) => typeof t === 'string');
    failures.push({ file: relative, tests });
  }
  if (!failures.length) return { status: 'ERROR', failures: [], reason: 'failed report names no files' };
  return { status: 'FAIL', failures };
}

/** A result is usable only if the checkout still names the tested tree after every run. */
export async function runRecordedTrain(batch, { verify, write, runSuite, rebuild, now }) {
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
  const status = await run('git', ['-C', batch.worktree, 'status', '--porcelain', '--untracked-files=no']);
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
    const rebuilt = await build(run, { repo: original.repo, repoDir, tmpdir, base: original.base, prs, operator, diagnostic: true });
    if (!rebuilt?.diagnostic || rebuilt.base !== original.base || rebuilt.repo !== original.repo || !Array.isArray(rebuilt.dropped) || rebuilt.dropped.length ||
        !Array.isArray(rebuilt.merged) || rebuilt.merged.length !== prs.length || rebuilt.merged.some((p, i) => p.number !== prs[i].number || p.head !== prs[i].head)) {
      throw new Error('diagnostic rebuild dropped or mismatched a pinned PR, base or mode');
    }
    return rebuilt;
  };
}
