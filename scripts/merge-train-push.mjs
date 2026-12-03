/** #5906: publish only a live, exactly-tested merge batch. The operator supplies its existing git credential/grant. */
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBuildState, verifyBuiltHead, writeTestState, TEST_STATE_FILE } from './merge-train-test.mjs';
import { spawnRunner, list, inBlockedWindow } from './merge-train.mjs';

// Receipt consumed by #5907, in the worktree's own git directory.
export const PUSH_STATE_FILE = 'merge-train-push.json';
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const fail = message => { throw new Error(message); };
function json(run, command, args) {
  const r = run(command, args);
  if (r.code !== 0) fail(`${command} verification/read failed (exit ${r.code})`);
  try { return JSON.parse(r.stdout); } catch { fail(`${command} verification/read returned invalid JSON`); }
}
function git(run, worktree, args, label) {
  const r = run('git', ['-C', worktree, ...args]);
  if (r.code !== 0) fail(`${label} failed (exit ${r.code})`);
  return r.stdout.trim();
}

/** No caller-supplied push options or refspecs: publish the tested immutable object, never a mutable HEAD or force. */
export function guardedPushArgs(worktree, head, extra = []) {
  if (!sha(head) || extra.length) fail('force/options/custom refspecs are forbidden');
  return ['-C', worktree, 'push', 'origin', `${head}:refs/heads/main`];
}
function tested(batch, r) {
  const expected = batch.merged.map(({ number, head }) => ({ number, head }));
  if (r?.version !== 1 || r.repo !== batch.repo || r.baseMain !== batch.base || r.batchHead !== batch.head ||
      r.suite !== 'PASS' || r.historical !== false || r.diagnostic !== false ||
      r.maxWorkers !== 12 || r.testSlot !== false || !Number.isFinite(r.wallSeconds) || r.wallSeconds < 0 ||
      !Array.isArray(r.failures) || r.failures.length || r.reason !== null ||
      JSON.stringify(r.prs) !== JSON.stringify(expected)) fail('test result is not a full green result for this exact live batch; rebuild and retest');
}

/** All guards also run in default no-push mode. No gh/hadron mutation, credential read or ruleset change. */
export async function pushTrain({ worktree, operator, push = false, run = spawnRunner, now = () => new Date(),
  checkReady = (r, repo, number, who, at) => list(r, { repo, prs: [number], operator: who, now: at })[0] }) {
  if (!operator) fail('push requires --operator');
  const { state: batch, gitDir } = readBuildState(worktree, run);
  if (!/^[\w.-]+\/[\w.-]+$/.test(batch.repo)) fail('invalid batch repository');
  // Shared exclusion with slice 3: never consume an in-flight test result or let testing invalidate one during push.
  const lock = join(gitDir, 'merge-train-test.lock');
  try { mkdirSync(lock, { mode: 0o700 }); } catch { fail('test/push already running or lock needs operator inspection'); }
  let published = false;
  try {
    // A prior success must never survive a new failed/unverified attempt. The lock prevents a concurrent producer.
    rmSync(join(gitDir, PUSH_STATE_FILE), { force: true });
    if (batch.historical || batch.diagnostic) fail('historical/diagnostic batches cannot be pushed');
    let result;
    try { result = JSON.parse(readFileSync(join(gitDir, TEST_STATE_FILE), 'utf8')); } catch { fail('test result missing or unreadable'); }
    tested(batch, result);
    if (!await verifyBuiltHead(batch, run)) fail('worktree differs from the clean tested checkout');
    const clock = () => {
      const at = now();
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) fail('unreadable clock');
      return at;
    };
    const closures = new Map();
    const checkMain = () => {
      git(run, worktree, ['fetch', '--no-tags', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 'fresh main fetch');
      const current = git(run, worktree, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], 'reading main');
      if (current !== batch.base) fail('main moved since the tested base; rebuild and retest');
      git(run, worktree, ['merge-base', '--is-ancestor', current, batch.head], 'tested head must descend from current main');
    };
    const check = () => {
      const at = clock();
      if (inBlockedWindow(at)) fail('blocked push window: UTC :15 through :27; wait until :28');
      checkMain();
      for (const p of batch.merged) {
        const row = checkReady(run, batch.repo, p.number, operator, at.getTime());
        if (row?.status !== 'ELIGIBLE' || row.head !== p.head) fail(`#${p.number} is not ready at its tested head: ${JSON.stringify(row?.reasons ?? [])}`);
        if (row.migration && (!row.receipt || row.manualCheck)) fail(`#${p.number} migration receipt/main baseline requires manual verification until #5914; refusing automated push`);
      }
    };
    check();
    for (const p of batch.merged) {
      const [owner, name] = batch.repo.split('/');
      const refs = json(run, 'gh', ['api', 'graphql', '-f', 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:100){nodes{url} pageInfo{hasNextPage}}}}}', '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${p.number}`]);
      const connection = refs?.data?.repository?.pullRequest?.closingIssuesReferences;
      if (refs.errors || !Array.isArray(connection?.nodes) || connection.pageInfo?.hasNextPage !== false) fail('closing issue verification data unreadable or truncated');
      const issues = connection.nodes.map(issue => {
        const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/.exec(issue.url ?? '');
        if (!m) fail('closing issue verification URL unreadable');
        return { url: issue.url, endpoint: `repos/${m[1]}/issues/${m[2]}` };
      });
      closures.set(p.number, issues);
    }
    // Reads can take time: recheck readiness, main and clock immediately before the irreversible operation.
    check();
    if (!await verifyBuiltHead(batch, run)) fail('worktree differs from clean tested checkout before push');
    checkMain();
    if (inBlockedWindow(clock())) fail('blocked push window: UTC :15 through :27; wait until :28');
    const record = { version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head, pushedAt: null, verified: false, prs: [], status: 'DRY_RUN' };
    if (!push) return record;
    git(run, worktree, guardedPushArgs(worktree, batch.head).slice(2), 'non-force push');
    published = true;
    git(run, worktree, ['fetch', '--no-tags', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 'post-push main fetch');
    const remoteHead = git(run, worktree, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], 'post-push main read');
    git(run, worktree, ['merge-base', '--is-ancestor', batch.head, remoteHead], 'verifying pushed batch on remote main');
    record.pushedAt = clock().toISOString();
    for (const p of batch.merged) {
      const pr = json(run, 'gh', ['api', `repos/${batch.repo}/pulls/${p.number}`]);
      if (pr.merged !== true || pr.head?.sha !== p.head || !sha(pr.merge_commit_sha)) fail(`#${p.number} is not verified merged at its recorded head`);
      git(run, worktree, ['merge-base', '--is-ancestor', pr.merge_commit_sha, batch.head], `verifying #${p.number} merge commit in batch`);
      const closedIssues = [];
      for (const issue of closures.get(p.number)) {
        if (json(run, 'gh', ['api', issue.endpoint]).state !== 'closed') fail(`closing issue is not verified closed: ${issue.url}`);
        closedIssues.push(issue.url);
      }
      record.prs.push({ number: p.number, head: p.head, mergeCommit: pr.merge_commit_sha, closedIssues });
    }
    record.verified = true; record.status = 'PUSHED';
    // Reuse the slice-3 atomic writer, in a private staging directory, to avoid a partially written success receipt.
    const staging = join(gitDir, 'merge-train-push-receipt');
    mkdirSync(staging, { mode: 0o700 });
    try {
      writeTestState(staging, record);
      const { renameSync } = await import('node:fs');
      renameSync(join(staging, TEST_STATE_FILE), join(gitDir, PUSH_STATE_FILE));
    } finally { rmSync(staging, { recursive: true, force: true }); }
    return { ...record, receiptFile: join(gitDir, PUSH_STATE_FILE) };
  } catch (e) {
    if (published) throw new Error(`PUSH SUCCEEDED but post-push verification/receipt failed; inspect remote main, do not blindly retry: ${e.message}`);
    throw e;
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

export async function cli(argv) {
  let worktree, operator, push = false;
  for (let i = 0; i < argv.length; i++) {
    if (['--worktree', '--operator'].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      if (argv[i++] === '--worktree') worktree = argv[i]; else operator = argv[i];
    } else if (argv[i] === '--push') push = true;
    else if (argv[i] === '--no-push') push = false;
    else { console.error(`unknown or incomplete argument: ${argv[i]}`); return 2; }
  }
  try { console.log(JSON.stringify(await pushTrain({ worktree, operator, push }), null, 2)); return 0; }
  catch (e) { console.error(e.message); return 1; }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await cli(process.argv.slice(2));
