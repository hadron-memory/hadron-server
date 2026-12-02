#!/usr/bin/env node
/**
 * hadron-server#5901 — the local merge train, scripted. Slice 1 (#5903): the skeleton and `list`.
 *
 * The train (runbook hrn:node:hadronmemory.com:hadron-dev-team-shared:coordination:server-merge-train) merges ready PRs
 * into `main` in local batches. This script does its mechanical steps and leaves the operator only the judgement calls:
 * which PRs go in, and whether to push. Later slices add `build` (#5904), `test` (#5905), `push` (#5906) and `record`
 * (#5907) to the dispatch table below.
 *
 *   node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--json]
 *
 * `list` reads every open non-draft PR (or the `--pr` ones) and marks it ELIGIBLE or HELD with every reason. Never
 * ELIGIBLE by default: a missing fact, a failed command or an unreadable marker is a HELD reason, not a pass.
 *
 * ## Where each fact comes from (#5901 gate delta 1, each confirmed against live output on 2026-12-02)
 *
 * - Open PRs: `gh api repos/<repo>/pulls?state=open&per_page=100 --paginate` (REST: GraphQL quota runs out).
 * - Head SHA, `mergeable_state`, draft, open or closed: `gh api repos/<repo>/pulls/<n>`. A PR that is not open (closed or
 *   merged, e.g. named with `--pr`) is HELD, and so is every `mergeable_state` but `clean`.
 * - Changed files (a migration needs a prod-preflight receipt): `gh api repos/<repo>/pulls/<n>/files --paginate`, with
 *   each entry's `filename` and, for a rename, its `previous_filename` (a migration renamed out of the directory still
 *   counts). The endpoint lists at most 3000 files, so a list of 3000 or more may be cut short and is HELD.
 * - PR comments (markers and receipts): `gh api repos/<repo>/issues/<n>/comments --paginate`.
 * - Tasks referencing the PR: `hadron team task list --ref <PR URL> --ref-kind pull-request --limit 200 --json`.
 * - The build task: the root among those tasks (its parent is not one of them) with a `pr.frozen` event for this PR
 *   (`hadron team events --task <id> --type pr.frozen --newest --limit 1 --json`; payload `{head, pullRequest}`). The
 *   newest one is the frozen head. Task properties are never read: they are opaque and never protocol inputs
 *   (src/lib/agentTasks/prProtocol.ts, cor:agt:050:28).
 * - Seats at the head: `hadron team pr readiness <build> --head <sha> --json` (`{ready, head, slots}`; exit 5 with
 *   PR_HEAD_NOT_FROZEN when the head is not the frozen one).
 * - The ready call: `hadron team events --task <build> --type pr.ready --newest --limit 200 --json`, payload `{head}`.
 *   **`pr.ready` is the BUILD ASSIGNEE's ready call** (`recordReadyCall`, src/api/graphql/schema/resolvers.prProtocol.ts,
 *   which only the build task's assignee may call, at the frozen head, once readiness is READY). A coordinator's ready
 *   call is a different act and is not read as one (#5903, Xenophon's CHECKED condition; confirmed on AT0.12170.1,
 *   hadron-server#5860, whose `pr.ready` actor is the build assignee).
 * - The completion task: an open (PENDING or STARTED) child of the build task whose title starts `Complete` and whose
 *   title or description names the head (the full SHA or its first 8 characters, in either), read from
 *   `hadron team task list --parent <build> --limit 200 --json` (a completion task may carry the PR only as its `source`,
 *   so the `--ref` list does not return it). Its assignee must be the operator: `--operator <worker name>`; without it
 *   every PR is HELD, never passed unchecked.
 * - The seats at the head are printed from the readiness answer (slot, verdict, seat task, whether it counts).
 *
 * ## Merge-time markers (#5901 gate delta 2)
 *
 * One per line, in the completion task's description or a PR comment by a repository member (author association OWNER,
 * MEMBER or COLLABORATOR; anyone can comment on this public repository, so nobody else's line counts):
 *
 *   merge-window: not 15-27              the batch is not pushed at minutes 15-27 past the hour (the pg_dump window)
 *   prod-preflight: required             HELD until a receipt at the exact head
 *   prod-preflight: receipt <URL>        the URL of a comment on THIS PR, by a member, whose body names the full head SHA
 *   merge-hold: <reason>                 HELD
 *   merge-hold: released <who> <why>     releases every hold before it; a hold after it holds again
 *
 * The receipt comment itself must carry the line `prod-preflight: ok <full head SHA>` (Hugo's passing check at that
 * head); a comment that only mentions the head (a seat receipt, a freeze note, a failed preflight) is not a receipt.
 * Order for releases: the completion task's description first, then member comments oldest first.
 *
 * A line is read as a marker when it starts with one of these keys (any case) once the Markdown a member would plausibly
 * write around it is removed: a quote (`>`), a list bullet (`-`, `*`, `+`, `1.`, `1)`), a task box (`[ ]`, `[x]`), and code
 * or emphasis (`` ` ``, `*`, `_`) around the key, the colon or the whole line. A marker line that does not then match its
 * form exactly is unreadable, and an unreadable marker is HELD. A key mentioned mid-line, in prose, is not a marker. A PR that changes `prisma/migrations/` needs a receipt whether or not
 * it says `prod-preflight: required` (the push guard of #5906 refuses it too).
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
  NO_COMPLETION_TASK: 'NO_COMPLETION_TASK',
  COMPLETION_TASK_AMBIGUOUS: 'COMPLETION_TASK_AMBIGUOUS',
  COMPLETION_NOT_OPERATOR: 'COMPLETION_NOT_OPERATOR',
  MARKER_UNREADABLE: 'MARKER_UNREADABLE',
  MERGE_HOLD: 'MERGE_HOLD',
  PREFLIGHT_NO_RECEIPT: 'PREFLIGHT_NO_RECEIPT',
  DATA_UNAVAILABLE: 'DATA_UNAVAILABLE',
});

/** The pull-request files endpoint lists at most this many files. */
const FILES_CAP = 3000;
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const SHA40 = /^[0-9a-f]{40}$/;

// ---------------------------------------------------------------------------------------------------------------------
// The marker parser (exported for the push guard, #5906)
// ---------------------------------------------------------------------------------------------------------------------

const MARKER_KEYS = ['merge-window', 'prod-preflight', 'merge-hold'];
const MARKER_FORMS = [
  { re: /^merge-window:\s*not 15-27$/, apply: (m, out) => { out.dumpWindow = true; } },
  { re: /^prod-preflight:\s*required$/, apply: (m, out) => { out.preflightRequired = true; } },
  { re: /^prod-preflight:\s*receipt\s+(\S+)$/, apply: (m, out) => { out.receipts.push(m[1]); } },
  { re: /^prod-preflight:\s*ok\s+([0-9a-f]{40})$/, apply: (m, out) => { out.oks.push(m[1]); } },
  { re: /^merge-hold:\s*released\s+(\S+)\s+(\S.*)$/, apply: (m, out) => { out.holdLog.push({ release: `${m[1]} ${m[2].trim()}` }); } },
  // `released` with no who and why is unreadable (falls through every form), never a hold whose reason is "released"
  { re: /^merge-hold:\s*(?!released\b)(\S.*)$/, apply: (m, out) => { out.holdLog.push({ hold: m[1].trim() }); } },
];

const emptyMarkers = () => ({ dumpWindow: false, preflightRequired: false, receipts: [], oks: [], holdLog: [], holds: [], unreadable: [] });

/** The holds still active after a log of holds and releases, in order: a release clears every hold before it. */
function activeHolds(log) {
  let holds = [];
  for (const e of log) holds = e.release ? [] : [...holds, e.hold];
  return holds;
}

const EMPHASIS = /[`*_]/;

/**
 * One line with the Markdown around a marker removed (security P2-1 on #5908): quotes, list bullets, task boxes, and code
 * or emphasis at the start, around the key's colon and at the end. A member who writes `` `merge-hold: x` `` or
 * `**merge-hold:** x` means a hold, so it must hold, not be ignored. Returns null when the line holds no marker key.
 */
function markerLine(raw) {
  let line = raw.trim();
  for (let prev = null; prev !== line;) {
    prev = line;
    line = line
      .replace(/^>\s*/, '')
      .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .trim();
  }
  while (line && EMPHASIS.test(line[0])) line = line.slice(1);
  const key = MARKER_KEYS.find((k) => line.toLowerCase().startsWith(k));
  if (!key) return null;
  let rest = line.slice(key.length).replace(/^[`*_]*:[`*_]*/, ':');
  while (rest && EMPHASIS.test(rest[rest.length - 1])) rest = rest.slice(0, -1);
  return `${line.slice(0, key.length)}${rest}`.trim();
}

/**
 * Parse the merge-time markers in one text. Returns `{ dumpWindow, preflightRequired, receipts, holds, unreadable }`;
 * `unreadable` holds every marker line (see `markerLine`) that is not one of the exact forms.
 */
export function parseMarkers(text) {
  const out = emptyMarkers();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = markerLine(raw);
    if (line === null) continue;
    const form = MARKER_FORMS.find((f) => f.re.test(line));
    if (!form) { out.unreadable.push(line); continue; }
    form.apply(line.match(form.re), out);
  }
  out.holds = activeHolds(out.holdLog);
  return out;
}

/** Merge several parsed marker sets into one, IN ORDER: a release in a later set releases the holds of earlier ones. */
export function mergeMarkers(sets) {
  const out = emptyMarkers();
  for (const s of sets) {
    out.dumpWindow ||= s.dumpWindow;
    out.preflightRequired ||= s.preflightRequired;
    out.receipts.push(...s.receipts);
    out.oks.push(...s.oks);
    out.holdLog.push(...s.holdLog);
    out.unreadable.push(...s.unreadable);
  }
  out.holds = activeHolds(out.holdLog);
  return out;
}

/** The comment id a receipt URL names, when it is a comment on PR `number` of `repo`; otherwise null. */
export function receiptCommentId(url, repo, number) {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)#issuecomment-(\d+)$/.exec(url);
  if (!m || m[1] !== repo || Number(m[2]) !== number) return null;
  return Number(m[3]);
}

/**
 * Whether one receipt URL is a receipt AT `head`: a comment on this PR, by a repository member, carrying the line
 * `prod-preflight: ok <full head SHA>`. A comment that only names the head (a seat receipt, a freeze note, a failed
 * preflight), an ok for another head, a comment on another PR, or one by anyone else does not count. The head binds the
 * migration too: the migration files are part of the tree at that head.
 */
export function receiptHoldsAt(url, { repo, number, head, comments }) {
  const id = receiptCommentId(url, repo, number);
  if (id === null) return false;
  const c = comments.find((x) => x.id === id);
  return Boolean(c && TRUSTED_ASSOCIATIONS.has(c.assoc) && SHA40.test(head) && parseMarkers(c.body).oks.includes(head));
}

// ---------------------------------------------------------------------------------------------------------------------
// Classification: pure, over the facts `collect` gathers
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Decide ELIGIBLE or HELD for one PR. `facts` is what `collect` gathered; every missing fact is a HELD reason.
 * Returns `{ status, reasons: [{code, detail}], conditions: [string], markers }`.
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
  if (builds.length === 0) held(HELD.NO_BUILD_TASK, 'no task referencing this PR has a pr.frozen event for it');
  else if (builds.length > 1) held(HELD.BUILD_TASK_AMBIGUOUS, `${builds.length} tasks froze this PR: ${builds.map((b) => b.handle).join(', ')}`);
  const build = builds.length === 1 ? builds[0] : null;

  if (build) {
    if (!head || build.frozenHead !== head) held(HELD.HEAD_NOT_FROZEN, `frozen head ${short(build.frozenHead)} is not the PR head ${short(head)}`);
    if (facts.readiness?.ready !== true) held(HELD.NOT_READY, describeReadiness(facts.readiness));
    if (!head || !(facts.readyCalls ?? []).includes(head)) held(HELD.NO_READY_CALL, `no pr.ready (the build assignee's ready call) at ${short(head)}`);
  }

  const completions = build ? completionTasks(facts.children ?? [], build.id, head) : [];
  if (build && completions.length === 0) held(HELD.NO_COMPLETION_TASK, `no open completion task under ${build.handle} names ${short(head)}`);
  if (completions.length > 1) held(HELD.COMPLETION_TASK_AMBIGUOUS, `${completions.length} open completion tasks: ${completions.map((t) => t.handle).join(', ')}`);
  const completion = completions.length === 1 ? completions[0] : null;
  if (completion && !facts.operator) {
    held(HELD.COMPLETION_NOT_OPERATOR, `no --operator given: ${completion.handle}'s assignee (${completion.assignee?.name ?? 'nobody'}) is not checked`);
  } else if (completion && (completion.assignee?.name ?? '').toLowerCase() !== facts.operator.toLowerCase()) {
    held(HELD.COMPLETION_NOT_OPERATOR, `${completion.handle} is assigned to ${completion.assignee?.name ?? 'nobody'}, not ${facts.operator}`);
  }

  const comments = facts.comments ?? [];
  // oldest first, so a later release releases an earlier hold (GitHub lists them so; sorted here so no caller relies on it)
  const trusted = comments.filter((c) => TRUSTED_ASSOCIATIONS.has(c.assoc)).sort((a, b) => a.id - b.id);
  const markers = mergeMarkers([
    ...(completion ? [parseMarkers(completion.description)] : []),
    ...trusted.map((c) => parseMarkers(c.body)),
  ]);
  for (const line of markers.unreadable) held(HELD.MARKER_UNREADABLE, `unreadable marker: ${line}`);
  for (const reason of markers.holds) held(HELD.MERGE_HOLD, reason);

  const migration = (facts.files ?? []).some((f) => f.startsWith('prisma/migrations/'));
  if ((facts.fileEntries ?? 0) >= FILES_CAP) held(HELD.DATA_UNAVAILABLE, `files: ${facts.fileEntries} entries, at GitHub's ${FILES_CAP}-file cap, so the list may be cut short`);
  if (markers.preflightRequired || migration) {
    const ok = markers.receipts.some((url) => receiptHoldsAt(url, { repo: facts.repo, number: facts.number, head, comments }));
    if (!ok) held(HELD.PREFLIGHT_NO_RECEIPT, `${migration ? 'a migration PR' : 'prod-preflight: required'} with no receipt at ${short(head)}`);
  }

  const conditions = markers.dumpWindow ? ['merge-window: not 15-27 (no push at :15-:27)'] : [];
  const seats = (facts.readiness?.slots ?? []).map((x) => ({ slot: x.slot, verdict: x.verdict ?? null, state: x.state ?? null, task: x.currentTaskId ?? null, head: x.head ?? null, counts: x.counts === true }));
  return { status: reasons.length === 0 ? 'ELIGIBLE' : 'HELD', reasons, conditions, markers, seats, build: build?.handle ?? null, completion: completion?.handle ?? null };
}

function completionTasks(tasks, buildId, head) {
  if (!head) return [];
  return tasks.filter((t) =>
    t.parentTaskId === buildId
    && (t.status === 'PENDING' || t.status === 'STARTED')
    && /^Complete\b/.test(t.title ?? '')
    && `${t.title ?? ''} ${t.description ?? ''}`.includes(head.slice(0, 8)));
}

function describeReadiness(r) {
  if (!r) return 'readiness unavailable';
  if (r.error) return `readiness refused: ${r.error}`;
  const missing = (r.slots ?? []).filter((s) => !s.counts).map((s) => `${s.slot}=${s.verdict ?? s.state ?? '?'}`);
  return `not READY${missing.length ? ` (${missing.join(', ')})` : ''}`;
}

const short = (sha) => (sha ? String(sha).slice(0, 8) : '(none)');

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

  facts.pr = step('pull', () => runJson(run, 'gh', ['api', `repos/${repo}/pulls/${number}`, '--jq', '{draft, head: .head.sha, ref: .head.ref, state: .mergeable_state, prState: .state}']).value);
  const entries = step('files', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/pulls/${number}/files?per_page=100`, '--paginate', '--jq', '.[] | {f: .filename, p: .previous_filename}']));
  facts.fileEntries = entries?.length;
  facts.files = entries?.flatMap((e) => [e.f, e.p].filter((x) => typeof x === 'string'));
  facts.comments = step('comments', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/issues/${number}/comments?per_page=100`, '--paginate', '--jq', '.[] | {id, assoc: .author_association, body}']));

  const listed = step('tasks', () => runJson(run, 'hadron', ['team', 'task', 'list', '--ref', url, '--ref-kind', 'pull-request', '--limit', '200', '--json']).value);
  if (listed?.hasMore) facts.errors.push('tasks: more than 200 tasks reference this PR');
  facts.tasks = listed?.tasks ?? [];

  const ids = new Set(facts.tasks.map((t) => t.id));
  facts.buildTasks = [];
  for (const t of facts.tasks.filter((x) => !ids.has(x.parentTaskId))) {
    const ev = step(`pr.frozen of ${t.handle}`, () => runJson(run, 'hadron', ['team', 'events', '--task', t.id, '--type', 'pr.frozen', '--newest', '--limit', '1', '--json']).value);
    const last = ev?.events?.[0];
    if (last && last.payload?.pullRequest === url) facts.buildTasks.push({ id: t.id, handle: t.handle, frozenHead: last.payload.head });
  }

  if (facts.buildTasks.length === 1 && facts.pr?.head) {
    const build = facts.buildTasks[0];
    facts.readiness = step('readiness', () => {
      const r = runJson(run, 'hadron', ['team', 'pr', 'readiness', build.id, '--head', facts.pr.head, '--json'], { allowCodes: [0, 5] });
      return r.value?.error ? { ready: false, error: r.value.error.serverCode ?? r.value.error.message } : r.value;
    });
    const ready = step('pr.ready', () => runJson(run, 'hadron', ['team', 'events', '--task', build.id, '--type', 'pr.ready', '--newest', '--limit', '200', '--json']).value);
    facts.readyCalls = (ready?.events ?? []).filter((e) => e.type === 'pr.ready').map((e) => e.payload?.head).filter(Boolean);
  }
  if (facts.buildTasks.length === 1) {
    const children = step('children', () => runJson(run, 'hadron', ['team', 'task', 'list', '--parent', facts.buildTasks[0].id, '--limit', '200', '--json']).value);
    if (children?.hasMore) facts.errors.push('children: more than 200 children of the build task');
    facts.children = children?.tasks ?? [];
  }
  return facts;
}

/** `list`: one row per PR. */
export function list(run, { repo = DEFAULT_REPO, prs = [], operator = null } = {}) {
  let numbers = prs;
  if (numbers.length === 0) numbers = openPulls(run, repo).filter((p) => !p.draft).map((p) => p.number);
  return numbers.map((n) => {
    const facts = collect(run, repo, n, operator);
    const c = classify(facts);
    return { number: n, head: facts.pr?.head ?? null, mergeableState: facts.pr?.state ?? null, ...c, markers: undefined };
  });
}

function render(rows) {
  const lines = [];
  for (const r of rows) {
    lines.push(`#${r.number}  ${r.status}  head ${short(r.head)}  ${r.mergeableState ?? '?'}  build ${r.build ?? '-'}  completion ${r.completion ?? '-'}`);
    if (r.seats?.length) lines.push(`    seats: ${r.seats.map((x) => `${x.slot}=${x.verdict ?? x.state ?? '?'} (${x.task ?? 'no seat'}, ${x.counts ? 'counts' : 'does not count'})`).join('; ')}`);
    for (const c of r.conditions) lines.push(`    condition: ${c}`);
    for (const x of r.reasons) lines.push(`    HELD ${x.code}: ${x.detail}`);
  }
  const eligible = rows.filter((r) => r.status === 'ELIGIBLE').length;
  lines.push(`${eligible} ELIGIBLE, ${rows.length - eligible} HELD`);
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
    return opts.json ? JSON.stringify(rows, null, 2) : render(rows);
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
