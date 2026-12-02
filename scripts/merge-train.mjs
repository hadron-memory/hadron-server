#!/usr/bin/env node
/**
 * hadron-server#5901 — the local merge train, scripted. Slice 1 (#5903): the skeleton and `list`.
 *
 * The merge-train operator (role `merge-train-operator`) merges ready PRs into `main` in local batches. This script does
 * the mechanical steps and leaves the operator only the judgement calls: which PRs go in, and whether to push. Later
 * slices add `build` (#5904), `test` (#5905), `push` (#5906) and `record` (#5907) to the dispatch table below.
 *
 *   node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--json]
 *
 * `list` reads every open non-draft PR (or the `--pr` ones), marks each ELIGIBLE or HELD with every reason, and plans
 * the next train. Never ELIGIBLE by default: a missing fact or a failed command is a HELD reason, not a pass.
 *
 * Holger's rulings of 2026-12-02 (#5901 comment 7341481885): a task asks for a work RESULT, not how it is done. So
 * there are no merge-time marker lines: the completion manager creates a MERGE task (a child of its own completion task)
 * that the platform assigns to a merge-train operator, with an optional priority; a hold is the operator's own act; a
 * production preflight is a fact about the PR (it carries a migration; Hugo's receipt at the head).
 *
 * ## Where each fact comes from (#5901 gate delta 1, each confirmed against live output on 2026-12-02)
 *
 * - Open PRs: `gh api repos/<repo>/pulls?state=open&per_page=100 --paginate` (REST: GraphQL quota runs out).
 * - Head SHA, `mergeable_state`, draft, open or closed: `gh api repos/<repo>/pulls/<n>`. A PR that is not open (closed or
 *   merged, e.g. named with `--pr`) is HELD, and so is every `mergeable_state` but `clean`.
 * - Changed files: `gh api repos/<repo>/pulls/<n>/files --paginate`, each entry's `filename` and, for a rename, its
 *   `previous_filename` (a migration renamed out of `prisma/migrations/` still counts). The endpoint lists at most 3000
 *   files, so a list of 3000 or more may be cut short and is HELD.
 * - PR comments (preflight receipts): `gh api repos/<repo>/issues/<n>/comments --paginate`.
 * - Tasks carrying the PR: `hadron team task list --ref <PR URL> --ref-kind pull-request` and
 *   `hadron team task list --source <PR URL>` (each `--limit 200 --json`), joined by id. Both are read because a task
 *   created with only `--source` has no pull-request reference (the completion task on hadron-server#5773, AT0.11999.14).
 * - The build task: the root among those tasks (its parent is not one of them) with a `pr.frozen` event for this PR
 *   (`hadron team events --task <id> --type pr.frozen --newest --limit 1 --json`; payload `{head, pullRequest}`). The
 *   newest one is the frozen head.
 * - Seats at the head: `hadron team pr readiness <build> --head <sha> --json` (`{ready, head, slots}`; exit 5 with
 *   PR_HEAD_NOT_FROZEN when the head is not the frozen one). Printed per seat (slot, verdict, seat task, counts).
 * - The ready call: `hadron team events --task <build> --type pr.ready --newest --limit 200 --json`, payload `{head}`.
 *   **`pr.ready` is the BUILD ASSIGNEE's ready call** (`recordReadyCall`, src/api/graphql/schema/resolvers.prProtocol.ts,
 *   which only the build task's assignee may call, at the frozen head, once readiness is READY). A coordinator's ready
 *   call is a different act and is not read as one (#5903, Xenophon's CHECKED condition; confirmed on AT0.12170.1,
 *   hadron-server#5860, whose `pr.ready` actor is the build assignee).
 * - The completion tasks: the OPEN (PENDING or STARTED) children of the build task, from
 *   `hadron team task list --parent <build> --limit 200 --json`. No title is read.
 * - The merge task: an OPEN task carrying the PR (above) whose parent is one of those open children, assigned to the
 *   operator (`--operator <worker name>`, compared without case; without it every PR is HELD, never passed unchecked).
 *   No title is read.
 * - The priority: the merge task's `properties.priority`, exactly `P1`, `P2`, `P3` or `P4`; absent or null is P4. Any
 *   other value is unreadable and HELD. (Only a coordinator may ask for P1 or P2; who wrote the property is not
 *   recorded on the task, so the script cannot check it, and the operator does.)
 * - A migration PR's preflight receipt: a comment on this PR by a repository member (author association OWNER, MEMBER
 *   or COLLABORATOR) in the receipt format of `hrn:node:hadronmemory.com:dev:ops:alpha:prod-preflight-receipts` §5: its
 *   first line is `PROD PREFLIGHT RECEIPT — PASS` and one line is `PR: <repo name>#<n> at <full head SHA>`. A FAIL
 *   receipt, one for another PR or head, an abbreviated SHA, or a comment that only names the head is no receipt.
 *
 * ## The train (#5903; Holger's rulings 5 and 6)
 *
 * `planTrain` boards ELIGIBLE PRs only: a P1 goes alone (the earliest P1 by its merge task's arrival); otherwise P2,
 * then P3, then P4, each by the arrival of its merge task, up to `TRAIN_CAP` (6). It never waits to fill.
 *
 * The blocked window (the hourly pg_dump) is the fixed :15-:27 until #5911 gives the App a merge schedule;
 * `inBlockedWindow` is the one function the push guard (#5906) uses.
 *
 * The script runs only `gh` and `hadron`, through an injectable runner, so the tests drive it with fake output. It
 * holds, reads and stores no credential.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_REPO = 'hadron-memory/hadron-server';

/** Every HELD reason `list` can give. Each one has a test that turns red when its check is removed. */
export const HELD = Object.freeze({
  NOT_OPEN: 'NOT_OPEN',
  DRAFT: 'DRAFT',
  CONFLICTING: 'CONFLICTING',
  MERGEABILITY_UNKNOWN: 'MERGEABILITY_UNKNOWN',
  NOT_CLEAN: 'NOT_CLEAN',
  NO_BUILD_TASK: 'NO_BUILD_TASK',
  BUILD_TASK_AMBIGUOUS: 'BUILD_TASK_AMBIGUOUS',
  HEAD_NOT_FROZEN: 'HEAD_NOT_FROZEN',
  NOT_READY: 'NOT_READY',
  NO_READY_CALL: 'NO_READY_CALL',
  NO_MERGE_TASK: 'NO_MERGE_TASK',
  MERGE_TASK_AMBIGUOUS: 'MERGE_TASK_AMBIGUOUS',
  MERGE_TASK_NOT_OPERATOR: 'MERGE_TASK_NOT_OPERATOR',
  MERGE_TASK_UNREADABLE: 'MERGE_TASK_UNREADABLE',
  PREFLIGHT_NO_RECEIPT: 'PREFLIGHT_NO_RECEIPT',
  DATA_UNAVAILABLE: 'DATA_UNAVAILABLE',
});

/** At most this many PRs board one train (Holger's ruling 6; raised if PRs pile up again). */
export const TRAIN_CAP = 6;

/** The pg_dump window, minutes past the hour, inclusive. Fixed until #5911 supplies the App's merge schedule. */
export const BLOCKED_WINDOW = Object.freeze({ fromMinute: 15, toMinute: 27 });

/** Whether `now` falls in the blocked window (:15:00 through :27:59, any hour). The push guard (#5906) calls this. */
export function inBlockedWindow(now = new Date()) {
  const m = now.getUTCMinutes();
  return m >= BLOCKED_WINDOW.fromMinute && m <= BLOCKED_WINDOW.toMinute;
}

const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];
const DEFAULT_PRIORITY = 'P4';
/** The pull-request files endpoint lists at most this many files. */
const FILES_CAP = 3000;
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const OPEN = new Set(['PENDING', 'STARTED']);

// ---------------------------------------------------------------------------------------------------------------------
// Facts read from a task or a comment
// ---------------------------------------------------------------------------------------------------------------------

/** The merge task's priority: `{ priority }` for P1-P4 (absent or null is P4), `{ error }` for anything else. */
export function mergePriority(task) {
  const props = task?.properties;
  if (props === undefined) return { priority: DEFAULT_PRIORITY };
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return { error: 'its properties are not an object' };
  const p = props.priority;
  if (p === undefined || p === null) return { priority: DEFAULT_PRIORITY };
  if (typeof p === 'string' && PRIORITIES.includes(p)) return { priority: p };
  return { error: `properties.priority is ${JSON.stringify(p)}, not one of ${PRIORITIES.join(', ')}` };
}

/**
 * Whether one comment body is a PASSING preflight receipt for PR `number` of `repo` at `head`, in the runbook's format
 * (ops:alpha:prod-preflight-receipts §5): first line `PROD PREFLIGHT RECEIPT — PASS` (bold allowed), and a line
 * `PR: <repo name>#<n> at <full head SHA>` (the SHA may be in backticks). A quoted receipt is not one.
 */
export function isReceiptAt(body, { repo, number, head }) {
  if (!/^[0-9a-f]{40}$/.test(head ?? '')) return false;
  const lines = String(body ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = (lines[0] ?? '').replace(/^[*_#\s]+|[*_\s]+$/g, '');
  if (!/^PROD PREFLIGHT RECEIPT\s*[—–-]+\s*PASS\b/.test(first)) return false;
  const name = repo.split('/')[1];
  return lines.some((l) => {
    const m = /^PR:\s*(\S+)#(\d+)\s+at\s+`?([0-9a-f]+)`?(?:\s|$)/.exec(l);
    return Boolean(m && m[1] === name && Number(m[2]) === number && m[3] === head);
  });
}

const isMigration = (path) => path.startsWith('prisma/migrations/');

// ---------------------------------------------------------------------------------------------------------------------
// Classification: pure, over the facts `collect` gathers
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Decide ELIGIBLE or HELD for one PR. `facts` is what `collect` gathered; every missing fact is a HELD reason.
 */
export function classify(facts) {
  const reasons = [];
  const held = (code, detail) => reasons.push({ code, detail });
  for (const e of facts.errors ?? []) held(HELD.DATA_UNAVAILABLE, e);

  const pr = facts.pr;
  if (pr) {
    if (pr.prState !== 'open') held(HELD.NOT_OPEN, `the PR is ${pr.prState ?? 'in an unknown state'}, not open`);
    if (pr.draft) held(HELD.DRAFT, 'the PR is a draft');
    if (pr.state === 'dirty') held(HELD.CONFLICTING, 'mergeable_state is dirty: merge main first');
    else if (!pr.state || pr.state === 'unknown') held(HELD.MERGEABILITY_UNKNOWN, `mergeable_state is ${pr.state ?? 'missing'}: ask again`);
    else if (pr.state !== 'clean') held(HELD.NOT_CLEAN, `mergeable_state is ${pr.state}, not clean`);
  }
  const head = pr?.head;

  const builds = facts.buildTasks ?? [];
  if (builds.length === 0) held(HELD.NO_BUILD_TASK, 'no task carrying this PR has a pr.frozen event for it');
  else if (builds.length > 1) held(HELD.BUILD_TASK_AMBIGUOUS, `${builds.length} tasks froze this PR: ${builds.map((b) => b.handle).join(', ')}`);
  const build = builds.length === 1 ? builds[0] : null;

  if (build) {
    if (!head || build.frozenHead !== head) held(HELD.HEAD_NOT_FROZEN, `frozen head ${short(build.frozenHead)} is not the PR head ${short(head)}`);
    if (facts.readiness?.ready !== true) held(HELD.NOT_READY, describeReadiness(facts.readiness));
    if (!head || !(facts.readyCalls ?? []).includes(head)) held(HELD.NO_READY_CALL, `no pr.ready (the build assignee's ready call) at ${short(head)}`);
  }

  // The merge task: open, carrying the PR, a child of an open child (the completion task) of the build task.
  const completions = build ? (facts.children ?? []).filter((t) => t.parentTaskId === build.id && OPEN.has(t.status)) : [];
  const completionIds = new Set(completions.map((t) => t.id));
  const candidates = (facts.tasks ?? []).filter((t) => OPEN.has(t.status) && completionIds.has(t.parentTaskId));
  let merge = null;
  if (build && candidates.length === 0) {
    held(HELD.NO_MERGE_TASK, `no open merge task carrying this PR under an open child of ${build.handle}`);
  } else if (candidates.length > 0 && !facts.operator) {
    held(HELD.MERGE_TASK_NOT_OPERATOR, `no --operator given: the merge task's assignee (${names(candidates)}) is not checked`);
  } else if (candidates.length > 0) {
    const mine = candidates.filter((t) => (t.assignee?.name ?? '').toLowerCase() === facts.operator.toLowerCase());
    if (mine.length === 0) held(HELD.MERGE_TASK_NOT_OPERATOR, `${candidates.map((t) => t.handle).join(', ')} assigned to ${names(candidates)}, not ${facts.operator}`);
    else if (mine.length > 1) held(HELD.MERGE_TASK_AMBIGUOUS, `${mine.length} open merge tasks for ${facts.operator}: ${mine.map((t) => t.handle).join(', ')}`);
    else merge = mine[0];
  }

  let priority = null;
  if (merge) {
    const p = mergePriority(merge);
    if (p.error) held(HELD.MERGE_TASK_UNREADABLE, `${merge.handle}: ${p.error}`);
    else priority = p.priority;
  }

  if ((facts.fileEntries ?? 0) >= FILES_CAP) held(HELD.DATA_UNAVAILABLE, `files: ${facts.fileEntries} entries, at GitHub's ${FILES_CAP}-file cap, so the list may be cut short`);
  const migration = (facts.files ?? []).some(isMigration);
  let receipt = null;
  if (migration) {
    const found = (facts.comments ?? [])
      .filter((c) => TRUSTED_ASSOCIATIONS.has(c.assoc) && isReceiptAt(c.body, { repo: facts.repo, number: facts.number, head }))
      .sort((a, b) => b.id - a.id)[0];
    receipt = found?.url ?? null;
    if (!found) held(HELD.PREFLIGHT_NO_RECEIPT, `a migration PR with no PASS preflight receipt at ${short(head)}`);
  }

  const seats = (facts.readiness?.slots ?? []).map((x) => ({ slot: x.slot, verdict: x.verdict ?? null, state: x.state ?? null, task: x.currentTaskId ?? null, head: x.head ?? null, counts: x.counts === true }));
  return {
    status: reasons.length === 0 ? 'ELIGIBLE' : 'HELD',
    reasons,
    seats,
    build: build?.handle ?? null,
    completion: merge ? (completions.find((t) => t.id === merge.parentTaskId)?.handle ?? null) : null,
    merge: merge?.handle ?? null,
    priority,
    mergeCreatedAt: merge?.createdAt ?? null,
    migration,
    receipt,
  };
}

const names = (tasks) => [...new Set(tasks.map((t) => t.assignee?.name ?? 'nobody'))].join(', ');

function describeReadiness(r) {
  if (!r) return 'readiness unavailable';
  if (r.error) return `readiness refused: ${r.error}`;
  const missing = (r.slots ?? []).filter((s) => !s.counts).map((s) => `${s.slot}=${s.verdict ?? s.state ?? '?'}`);
  return `not READY${missing.length ? ` (${missing.join(', ')})` : ''}`;
}

const short = (sha) => (sha ? String(sha).slice(0, 8) : '(none)');

// ---------------------------------------------------------------------------------------------------------------------
// The train plan
// ---------------------------------------------------------------------------------------------------------------------

const byArrival = (a, b) => String(a.mergeCreatedAt ?? '').localeCompare(String(b.mergeCreatedAt ?? '')) || a.number - b.number;

/**
 * The next train from `list`'s rows: ELIGIBLE only; a P1 alone; otherwise by priority, then the merge task's arrival,
 * up to `cap`. Returns `{ prs, rule, cap }`.
 */
export function planTrain(rows, { cap = TRAIN_CAP } = {}) {
  const eligible = rows.filter((r) => r.status === 'ELIGIBLE');
  const p1 = eligible.filter((r) => r.priority === 'P1').sort(byArrival);
  if (p1.length > 0) return { prs: [p1[0].number], rule: 'P1: merged alone', cap };
  const rank = (r) => PRIORITIES.indexOf(r.priority ?? DEFAULT_PRIORITY);
  const order = [...eligible].sort((a, b) => rank(a) - rank(b) || byArrival(a, b));
  return { prs: order.slice(0, cap).map((r) => r.number), rule: `by priority, then arrival, at most ${cap}`, cap };
}

// ---------------------------------------------------------------------------------------------------------------------
// Collection: the commands, through an injectable runner
// ---------------------------------------------------------------------------------------------------------------------

/** The default runner: run a command without a shell. Returns `{ code, stdout, stderr }`. */
export function spawnRunner(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error) : '') };
}

class DataError extends Error {}

function runJson(run, cmd, args, { allowCodes = [0] } = {}) {
  const r = run(cmd, args);
  if (!allowCodes.includes(r.code)) throw new DataError(`${cmd} ${args.slice(0, 4).join(' ')} exited ${r.code}`);
  try {
    return { code: r.code, value: JSON.parse(r.stdout) };
  } catch {
    throw new DataError(`${cmd} ${args.slice(0, 4).join(' ')} printed no JSON`);
  }
}

/** `gh api … --jq '.[] | …'` prints one JSON value per line. */
function runJsonLines(run, cmd, args) {
  const r = run(cmd, args);
  if (r.code !== 0) throw new DataError(`${cmd} ${args.slice(0, 3).join(' ')} exited ${r.code}`);
  try {
    return r.stdout.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    throw new DataError(`${cmd} ${args.slice(0, 3).join(' ')} printed a line that is not JSON`);
  }
}

/** The open PR numbers, drafts included (classify holds a draft; `list` leaves them out). */
export function openPulls(run, repo) {
  return runJsonLines(run, 'gh', ['api', `repos/${repo}/pulls?state=open&per_page=100`, '--paginate', '--jq', '.[] | {number, draft}']);
}

/** Gather the facts for one PR. A failed command becomes an error in `facts.errors`, never a silent pass. */
export function collect(run, repo, number, operator) {
  const url = `https://github.com/${repo}/pull/${number}`;
  const facts = { repo, number, url, operator: operator ?? null, errors: [] };
  const step = (what, fn) => {
    try { return fn(); } catch (e) {
      if (!(e instanceof DataError)) throw e;
      facts.errors.push(`${what}: ${e.message}`);
      return undefined;
    }
  };
  const page = (what, args) => {
    const v = step(what, () => runJson(run, 'hadron', ['team', 'task', 'list', ...args, '--limit', '200', '--json']).value);
    if (v?.hasMore) facts.errors.push(`${what}: more than 200 tasks`);
    return v?.tasks ?? [];
  };

  facts.pr = step('pull', () => runJson(run, 'gh', ['api', `repos/${repo}/pulls/${number}`, '--jq', '{draft, head: .head.sha, ref: .head.ref, state: .mergeable_state, prState: .state}']).value);
  const entries = step('files', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/pulls/${number}/files?per_page=100`, '--paginate', '--jq', '.[] | {f: .filename, p: .previous_filename}']));
  facts.fileEntries = entries?.length;
  facts.files = entries?.flatMap((e) => [e.f, e.p].filter((x) => typeof x === 'string'));
  facts.comments = step('comments', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/issues/${number}/comments?per_page=100`, '--paginate', '--jq', '.[] | {id, url: .html_url, assoc: .author_association, body}']));

  const byId = new Map();
  for (const t of [...page('tasks by reference', ['--ref', url, '--ref-kind', 'pull-request']), ...page('tasks by source', ['--source', url])]) byId.set(t.id, t);
  facts.tasks = [...byId.values()];

  facts.buildTasks = [];
  for (const t of facts.tasks.filter((x) => !byId.has(x.parentTaskId))) {
    const ev = step(`pr.frozen of ${t.handle}`, () => runJson(run, 'hadron', ['team', 'events', '--task', t.id, '--type', 'pr.frozen', '--newest', '--limit', '1', '--json']).value);
    const last = ev?.events?.[0];
    if (last && last.payload?.pullRequest === url) facts.buildTasks.push({ id: t.id, handle: t.handle, frozenHead: last.payload.head });
  }

  if (facts.buildTasks.length === 1) {
    const build = facts.buildTasks[0];
    if (facts.pr?.head) {
      facts.readiness = step('readiness', () => {
        const r = runJson(run, 'hadron', ['team', 'pr', 'readiness', build.id, '--head', facts.pr.head, '--json'], { allowCodes: [0, 5] });
        return r.value?.error ? { ready: false, error: r.value.error.serverCode ?? r.value.error.message } : r.value;
      });
      const ready = step('pr.ready', () => runJson(run, 'hadron', ['team', 'events', '--task', build.id, '--type', 'pr.ready', '--newest', '--limit', '200', '--json']).value);
      facts.readyCalls = (ready?.events ?? []).filter((e) => e.type === 'pr.ready').map((e) => e.payload?.head).filter(Boolean);
    }
    facts.children = page('children of the build task', ['--parent', build.id]);
  }
  return facts;
}

/** `list`: one row per PR. */
export function list(run, { repo = DEFAULT_REPO, prs = [], operator = null } = {}) {
  let numbers = prs;
  if (numbers.length === 0) numbers = openPulls(run, repo).filter((p) => !p.draft).map((p) => p.number);
  return numbers.map((n) => {
    const facts = collect(run, repo, n, operator);
    return { number: n, head: facts.pr?.head ?? null, mergeableState: facts.pr?.state ?? null, ...classify(facts) };
  });
}

function render(rows, plan) {
  const lines = [];
  for (const r of rows) {
    lines.push(`#${r.number}  ${r.status}  head ${short(r.head)}  ${r.mergeableState ?? '?'}  build ${r.build ?? '-'}  completion ${r.completion ?? '-'}  merge ${r.merge ?? '-'} ${r.priority ?? '-'}`);
    if (r.seats?.length) lines.push(`    seats: ${r.seats.map((x) => `${x.slot}=${x.verdict ?? x.state ?? '?'} (${x.task ?? 'no seat'}, ${x.counts ? 'counts' : 'does not count'})`).join('; ')}`);
    if (r.migration) lines.push(`    migration: preflight receipt ${r.receipt ?? 'none at this head'}`);
    for (const x of r.reasons) lines.push(`    HELD ${x.code}: ${x.detail}`);
  }
  const eligible = rows.filter((r) => r.status === 'ELIGIBLE').length;
  lines.push(`${eligible} ELIGIBLE, ${rows.length - eligible} HELD`);
  lines.push(`next train: ${plan.prs.length ? plan.prs.map((n) => `#${n}`).join(' ') : '(none)'}  (${plan.rule})`);
  lines.push(`blocked window: :${BLOCKED_WINDOW.fromMinute}-:${BLOCKED_WINDOW.toMinute}${inBlockedWindow() ? ' (NOW)' : ''}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, json: false, prs: [], operator: null, repo: DEFAULT_REPO };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') opts.json = true;
    else if (a === '--pr') opts.prs.push(positiveInt(rest[++i], '--pr'));
    else if (a === '--operator') opts.operator = required(rest[++i], '--operator');
    else if (a === '--repo') opts.repo = required(rest[++i], '--repo');
    else throw new UsageError(`unknown argument: ${a}`);
  }
  return opts;
}

class UsageError extends Error {}
const required = (v, flag) => { if (!v || v.startsWith('--')) throw new UsageError(`${flag} needs a value`); return v; };
const positiveInt = (v, flag) => { if (!/^[1-9]\d*$/.test(v ?? '')) throw new UsageError(`${flag} needs a PR number`); return Number(v); };

const COMMANDS = {
  list: (run, opts) => {
    const rows = list(run, opts);
    const plan = planTrain(rows);
    return opts.json ? JSON.stringify({ rows, train: plan, blockedWindow: BLOCKED_WINDOW }, null, 2) : render(rows, plan);
  },
};

export const USAGE = 'usage: node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--repo <owner/name>] [--json]';

/** Run the command line; returns the exit code. */
export function main(argv, { run = spawnRunner, out = console.log, err = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`${e.message}\n${USAGE}`);
    return 2;
  }
  const command = COMMANDS[opts.command];
  if (!command) { err(USAGE); return 2; }
  try {
    out(command(run, opts));
    return 0;
  } catch (e) {
    if (!(e instanceof DataError)) throw e;
    err(e.message);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
