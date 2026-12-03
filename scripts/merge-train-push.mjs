/**
 * #5906: publish only a live, exactly-tested merge batch. The operator owns/trusts the checkout, receipts and git
 * configuration, including origin pointing at batch.repo. This is not a cryptographic attestation of ignored files.
 * No credential/ruleset management. Dry-run preserves delivery evidence; --verify-only recovers it without pushing.
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBuildState, verifyBuiltHead, writeTestState, TEST_STATE_FILE } from './merge-train-test.mjs';
import { spawnRunner, list, inBlockedWindow } from './merge-train.mjs';

export const PUSH_STATE_FILE = 'merge-train-push.json';
export const VERIFICATION_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000]);
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const fail = message => { throw new Error(message); };
class PendingVerification extends Error {}

/** Keep actionable git/gh diagnostics, scrub credential-bearing URL/header/token forms, and bound printed output. */
export function safeDiagnostic(value) {
  return String(value ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\b(https?|ssh):\/\/[^\s/]*@/gi, '$1://[REDACTED]@')
    .replace(/\bAuthorization:\s*(?:Basic|Bearer)\s+\S+/gi, 'Authorization: [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|hdr_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)/g, '[REDACTED]')
    .replace(/\b((?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*)[^\s&'"<>]+/gi, '$1[REDACTED]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, 1000);
}
const diagnostic = r => { const s = safeDiagnostic(r.stderr); return s ? `: ${s}` : ''; };
function readJson(run, command, args) {
  const r = run(command, args);
  if (r.code !== 0) fail(`${command} verification/read failed (exit ${r.code})${diagnostic(r)}`);
  try { return JSON.parse(r.stdout); } catch { fail(`${command} verification/read returned invalid JSON${diagnostic(r)}`); }
}
function gitValue(run, worktree, args, label) {
  const r = run('git', ['-C', worktree, ...args]);
  if (r.code !== 0) fail(`${label} failed (exit ${r.code})${diagnostic(r)}`);
  return r.stdout.trim();
}
/** Caller inputs never become options/refspecs: publish only a validated immutable object, without force. */
export function guardedPushArgs(head) {
  if (!sha(head)) fail('invalid immutable push head');
  return ['push', 'origin', `${head}:refs/heads/main`];
}
function assertGreenResult(batch, r) {
  const expected = batch.merged.map(({ number, head }) => ({ number, head }));
  if (r?.version !== 1 || r.repo !== batch.repo || r.baseMain !== batch.base || r.batchHead !== batch.head ||
      r.suite !== 'PASS' || r.historical !== false || r.diagnostic !== false ||
      r.maxWorkers !== 12 || r.testSlot !== false || !Number.isFinite(r.wallSeconds) || r.wallSeconds < 0 ||
      !Array.isArray(r.failures) || r.failures.length || r.reason !== null ||
      JSON.stringify(r.prs) !== JSON.stringify(expected)) fail('test result is not a full green result for this exact live batch; rebuild and retest');
}
function closingIssues(run, batch) {
  const [owner, name] = batch.repo.split('/');
  return new Map(batch.merged.map(p => {
    const refs = readJson(run, 'gh', ['api', 'graphql', '-f', 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:100){nodes{url} pageInfo{hasNextPage}}}}}', '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${p.number}`]);
    const connection = refs?.data?.repository?.pullRequest?.closingIssuesReferences;
    if (refs.errors || !Array.isArray(connection?.nodes) || connection.pageInfo?.hasNextPage !== false) fail('closing issue verification data unreadable or truncated');
    return [p.number, connection.nodes.map(issue => {
      const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/.exec(issue.url ?? '');
      if (!m || m[1].split('/').some(s => s === '.' || s === '..')) fail('closing issue verification URL unreadable');
      return { url: issue.url, endpoint: `repos/${m[1]}/issues/${m[2]}` };
    })];
  }));
}
function remoteHead(run, batch, label) {
  gitValue(run, batch.worktree, ['fetch', '--no-tags', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], `${label} main fetch`);
  return gitValue(run, batch.worktree, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], `${label} main read`);
}
const pendingRead = fn => { try { return fn(); } catch (e) { throw new PendingVerification(e.message); } };

/** Retry only read/verification operations. A pending GitHub merge/issue update never repeats git push. */
async function verifyPublished(run, batch, closures, wait) {
  for (let attempt = 0; ; attempt++) {
    try {
      const remote = pendingRead(() => remoteHead(run, batch, 'post-push'));
      pendingRead(() => gitValue(run, batch.worktree, ['merge-base', '--is-ancestor', batch.head, remote], 'verifying pushed batch on remote main'));
      const prs = [];
      for (const p of batch.merged) {
        const pr = pendingRead(() => readJson(run, 'gh', ['api', `repos/${batch.repo}/pulls/${p.number}`]));
        if (pr.head?.sha !== p.head) fail(`verification wrong: #${p.number} merged head differs from its recorded head`);
        if (pr.merged !== true || pr.merge_commit_sha == null) throw new PendingVerification(`#${p.number} is not yet reported merged`);
        if (!sha(pr.merge_commit_sha)) fail(`verification wrong: #${p.number} has an invalid merge commit SHA`);
        gitValue(run, batch.worktree, ['merge-base', '--is-ancestor', pr.merge_commit_sha, batch.head], `verifying #${p.number} merge commit in batch`);
        const closedIssues = [];
        for (const issue of closures.get(p.number)) {
          if (pendingRead(() => readJson(run, 'gh', ['api', issue.endpoint])).state !== 'closed') throw new PendingVerification(`closing issue is not yet closed: ${issue.url}`);
          closedIssues.push(issue.url);
        }
        prs.push({ number: p.number, head: p.head, mergeCommit: pr.merge_commit_sha, closedIssues, mergedAt: pr.merged_at });
      }
      return prs;
    } catch (e) {
      if (!(e instanceof PendingVerification)) throw e;
      if (attempt === VERIFICATION_DELAYS_MS.length) fail(`verification pending after ${attempt + 1} reads: ${e.message}`);
      await wait(VERIFICATION_DELAYS_MS[attempt]);
    }
  }
}
function writePushReceipt(gitDir, record) {
  const staging = mkdtempSync(join(gitDir, 'merge-train-push-'));
  try {
    // Slice 3's writer is schema-agnostic: JSON to an exclusive temporary file, followed by atomic rename.
    writeTestState(staging, record);
    renameSync(join(staging, TEST_STATE_FILE), join(gitDir, PUSH_STATE_FILE));
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

export async function pushTrain({ worktree, operator, push = false, verifyOnly = false, run = spawnRunner, now = () => new Date(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  checkReady = (r, repo, number, who, at) => list(r, { repo, prs: [number], operator: who, now: at })[0] }) {
  if (!operator) fail('push requires --operator');
  if (push && verifyOnly) fail('--push and --verify-only are mutually exclusive');
  const { state: batch, gitDir } = readBuildState(worktree, run);
  if (!/^[\w.-]+\/[\w.-]+$/.test(batch.repo) || batch.repo.split('/').some(s => s === '.' || s === '..')) fail('invalid batch repository');
  const lock = join(gitDir, 'merge-train-test.lock');
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (e) {
    if (e.code === 'EEXIST') fail('test/push already running or lock needs operator inspection');
    fail(`cannot acquire test/push lock: ${safeDiagnostic(e.message)}`);
  }
  let published = false, attempted = false;
  try {
    if (batch.historical || batch.diagnostic) fail('historical/diagnostic batches cannot be pushed');
    let result;
    try { result = JSON.parse(readFileSync(join(gitDir, TEST_STATE_FILE), 'utf8')); } catch { fail('test result missing or unreadable'); }
    assertGreenResult(batch, result);
    if (!await verifyBuiltHead(batch, run)) fail('worktree differs from the clean tested checkout');
    const clock = () => {
      const at = now();
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) fail('unreadable clock');
      return at;
    };
    const assertPushable = async () => {
      const at = clock();
      if (inBlockedWindow(at)) fail('blocked push window: UTC :15 through :27; wait until :28');
      for (const p of batch.merged) {
        const row = await checkReady(run, batch.repo, p.number, operator, at.getTime());
        if (row?.status !== 'ELIGIBLE' || row.head !== p.head) fail(`#${p.number} is not ready at its tested head: ${safeDiagnostic(JSON.stringify(row?.reasons ?? []))}`);
        if (row.migration && (!row.receipt || row.manualCheck)) fail(`#${p.number} migration receipt/main baseline requires manual verification until #5914; refusing automated push`);
      }
      const current = remoteHead(run, batch, 'fresh');
      if (current !== batch.base) fail('main moved since the tested base; rebuild and retest, or use --verify-only if the batch was already published');
      gitValue(run, worktree, ['merge-base', '--is-ancestor', current, batch.head], 'tested head must descend from current main');
      if (!await verifyBuiltHead(batch, run)) fail('worktree differs from clean tested checkout before push');
      const checkedAt = clock();
      if (inBlockedWindow(checkedAt)) fail('blocked push window: UTC :15 through :27; wait until :28');
      return checkedAt;
    };
    if (!verifyOnly) await assertPushable();
    const closures = closingIssues(run, batch);
    const record = { version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head, pushedAt: null, verified: false, recovered: verifyOnly, prs: [], status: 'DRY_RUN' };
    if (!verifyOnly) {
      // Final guard samples time/main after the slow closing-reference and eligibility reads.
      const checkedAt = await assertPushable();
      if (!push) return record; // Read-only attempts must not destroy a receipt the recorder has yet to consume.
      record.pushedAt = checkedAt.toISOString();
      // Invalidate only at the irreversible boundary. A failed actual push never leaves an older success in its place.
      rmSync(join(gitDir, PUSH_STATE_FILE), { force: true });
      attempted = true;
      const outcome = run('git', ['-C', worktree, ...guardedPushArgs(batch.head)]);
      record.pushExitCode = outcome.code;
      if (outcome.code === 0) published = true;
      else {
        const detail = `git push exited ${outcome.code}${diagnostic(outcome)}`;
        try {
          const remote = remoteHead(run, batch, 'ambiguous push');
          const ancestry = run('git', ['-C', worktree, 'merge-base', '--is-ancestor', batch.head, remote]);
          if (ancestry.code !== 0) fail(`remote does not confirm the pushed head (ancestry exit ${ancestry.code})${diagnostic(ancestry)}`);
          published = true; record.pushWarning = detail;
        } catch (e) { fail(`${detail}; ${e.message}`); }
      }
    }
    const verified = await verifyPublished(run, batch, closures, wait);
    if (verifyOnly) {
      // GitHub's last merge timestamp is the recoverable publication evidence; never invent a fresh push time.
      const times = verified.map(p => Date.parse(p.mergedAt ?? ''));
      if (times.some(t => !Number.isFinite(t))) fail('verification requires readable GitHub merged_at timestamps to recover pushedAt');
      record.pushedAt = new Date(Math.max(...times)).toISOString();
      record.pushedAtSource = 'github-merged-at';
    }
    record.prs = verified.map(({ mergedAt, ...pr }) => pr);
    record.verified = true; record.verifiedAt = clock().toISOString(); record.status = 'PUSHED';
    writePushReceipt(gitDir, record);
    return { ...record, receiptFile: join(gitDir, PUSH_STATE_FILE) };
  } catch (e) {
    if (published) throw new Error(`PUSH SUCCEEDED but verification/receipt failed; use --verify-only to recover without pushing: ${e.message}`);
    if (attempted) throw new Error(`PUSH OUTCOME UNCONFIRMED; inspect remote main, use --verify-only to recover, do not blindly retry: ${e.message}`);
    throw e;
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

export async function cli(argv, { execute = pushTrain, out = console.log, err = console.error } = {}) {
  let worktree, operator, mode = null;
  for (let i = 0; i < argv.length; i++) {
    if (['--worktree', '--operator'].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      if (argv[i++] === '--worktree') worktree = argv[i]; else operator = argv[i];
    } else if (['--push', '--no-push', '--verify-only'].includes(argv[i])) {
      if (mode && mode !== argv[i]) { err('push modes are mutually exclusive'); return 2; }
      mode = argv[i];
    } else { err(`unknown or incomplete argument: ${argv[i]}`); return 2; }
  }
  if (!worktree || !isAbsolute(worktree)) { err('push requires an absolute --worktree'); return 2; }
  try { out(JSON.stringify(await execute({ worktree, operator, push: mode === '--push', verifyOnly: mode === '--verify-only' }), null, 2)); return 0; }
  catch (e) { err(e.message); return 1; }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await cli(process.argv.slice(2));
