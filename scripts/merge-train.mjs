#!/usr/bin/env node
/**
 * hadron-server#5901 — the local merge train, scripted. Slice 1 (#5903): the skeleton and `list`. Slice 2 (#5904): `build`.
 *
 * The merge-train operator (role `merge-train-operator`) merges ready PRs into `main` in local batches. This script does
 * the mechanical steps and leaves the operator only the judgement calls: which PRs go in, and whether to push. Slice 4 (#5906) adds guarded `push`; slice 5 (#5907) adds `record`.
 *
 *   node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--json]
 *   TMPDIR=<short on-disk dir> node scripts/merge-train.mjs build <n>[@<sha>]... --operator <worker> [--json]
 *   TMPDIR=<short on-disk dir> node scripts/merge-train.mjs build <n>... --historical --base <commit> --no-push [--json]
 *   TMPDIR=<short on-disk dir> node scripts/merge-train.mjs test --worktree <absolute path> --operator <worker> [--workers <n>] [--test-slot]
 *
 * The test default is 12 workers for the merge-train operator's explicitly authorized train only. Other full suites
 * on orca1 use `--workers 4 --test-slot`; the operator must confirm its current host-load grant before running 12.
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
 * - The completion tasks: the OPEN (PENDING or STARTED) children of the build task that are not seats (a seat carries
 *   `properties["review.slot"]`), from `hadron team task list --parent <build> --limit 200 --json`. No title is read.
 * - The merge task (#5901: "created by the completion manager and assigned to a merge-train-operator"): an OPEN task
 *   carrying the PR (above) whose parent is one of those completion tasks, created by that completion task's assignee
 *   (compared by worker id; a missing id never matches), and assigned to the
 *   operator (`--operator <worker name>`, compared without case; without it every PR is HELD, never passed unchecked).
 *   No title is read. The invariant this rests on (Xenophon's Q1 (a) ruling on #5908): under its own completion task
 *   the completion manager gives the operator exactly ONE task carrying the PR, and that task is the merge task; other
 *   work for the operator goes in a task that does not carry the PR. Two such tasks are MERGE_TASK_AMBIGUOUS.
 * - The priority: the merge task's `properties.priority`, exactly `P1`, `P2`, `P3` or `P4`; absent or null is P4. Any
 *   other value is unreadable and HELD. (Only a coordinator may ask for P1 or P2; who wrote the property is not
 *   recorded on the task, so the script cannot check it, and the operator does.)
 * - A migration PR's preflight receipt (`judgePreflight`, shared with the #5906 push guard; Xenophon's ruling on #5903,
 *   runbook `hrn:node:hadronmemory.com:dev:ops:alpha:prod-preflight-receipts` §5 and §6): a comment on this PR by a
 *   repository member (author association OWNER, MEMBER or COLLABORATOR) whose first line is
 *   exactly `PROD PREFLIGHT RECEIPT — PASS`, with a line `PR: <repo name>#<n> at <full SHA>`, a line `Main: <full SHA of main when it ran>` and one `<dir> sha256 <hash>` per
 *   migration. It is bound to the migrations, not the head: it holds at a later head while every listed hash equals
 *   the sha256 of that `migration.sql` at the PR head (`gh api repos/<repo>/contents/<path>?ref=<head>`, base64), and
 *   it lists every migration the PR adds or changes. HELD when: no such receipt (a FAIL one, one for another PR, or a
 *   non-member's is none); a hash changed or a migration is not listed; the receipt is over 72 hours old; or main has
 *   gained a migration since the receipt (a directory in main's `prisma/migrations` now that was not there at the
 *   SHA the receipt's `Main: <40-hex>` line records, which must be on main now: `gh api repos/<repo>/compare/main...<sha>`
 *   is `behind` or `identical`, then `gh api repos/<repo>/git/trees/<sha>:prisma/migrations`; a directory
 *   with the PR's own name counts too). A receipt with no full `Main:` SHA, one not on main, or one committed after
 *   the receipt was posted is HELD (PREFLIGHT_MAIN_SHA_INVALID): a merge base is not main at the receipt (#5908 gate
 *   Q2). The `Main:` line is the receipt's own word: an edit moving it to another main commit made before the receipt
 *   was posted is not detected (members write receipts; who may is out of #5914's scope). Only this PR's member
 *   receipts are looked up, and one whose lookup fails holds only itself. Whether that newer
 *   migration touches the same tables is the operator's call; the script never passes it. A change under
 *   `prisma/migrations/` that is not a present `migration.sql` (a removed or renamed-away migration, a lock file) has no
 *   hash to check and is HELD on its own.
 *
 * `push --worktree <path> --operator <worker> [--push|--no-push]` consumes the worktree git-dir build/test receipts.
 * Default no-push checks every guard without publishing. Explicit --push publishes the exact green 12-worker batch
 * to origin/main without force; it rechecks ready heads, current main and UTC :15-:27, then verifies remote main, PR
 * merges and closing issues. A verified atomic merge-train-push.json receipt is written only on complete success.
 * An actual push invalidates old receipts at its irreversible boundary under the shared test/push lock; dry-runs preserve them. --verify-only recovers missing receipts without another push, using GitHub merged_at as the publication timestamp. An unverified post-push outcome exits
 * nonzero and names --verify-only recovery; bounded backoff allows pending GitHub state to settle. Ambiguous nonzero git exits are checked against remote main and reported explicitly. No credentials or ruleset changes. Migration receipt/Main-SHA checks are shared with list (#5914); push requires its ELIGIBLE verdict plus receipt presence. No App schedule shape has been agreed: fixed UTC
 * :15-:27 remains the fallback. Historical/diagnostic test results and reduced-worker runs cannot be published.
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
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
  ALREADY_INCLUDED: 'ALREADY_INCLUDED',
  NO_READY_CALL: 'NO_READY_CALL',
  NO_MERGE_TASK: 'NO_MERGE_TASK',
  MERGE_TASK_AMBIGUOUS: 'MERGE_TASK_AMBIGUOUS',
  MERGE_TASK_NOT_OPERATOR: 'MERGE_TASK_NOT_OPERATOR',
  MERGE_TASK_UNREADABLE: 'MERGE_TASK_UNREADABLE',
  PREFLIGHT_NO_RECEIPT: 'PREFLIGHT_NO_RECEIPT',
  PREFLIGHT_HASH_CHANGED: 'PREFLIGHT_HASH_CHANGED',
  PREFLIGHT_RECEIPT_STALE: 'PREFLIGHT_RECEIPT_STALE',
  PREFLIGHT_MAIN_MIGRATION: 'PREFLIGHT_MAIN_MIGRATION',
  PREFLIGHT_MAIN_SHA_INVALID: 'PREFLIGHT_MAIN_SHA_INVALID',
  MIGRATION_UNVERIFIABLE: 'MIGRATION_UNVERIFIABLE',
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
/** A receipt older than this at merge is HELD (runbook §6). */
export const RECEIPT_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const MIGRATION_SQL = /^prisma\/migrations\/([^/]+)\/migration\.sql$/;

// ---------------------------------------------------------------------------------------------------------------------
// Facts read from a task or a comment
// ---------------------------------------------------------------------------------------------------------------------

/** The merge task's priority: `{ priority }` for P1-P4 (properties or priority absent or null is P4), `{ error }` for anything else. */
export function mergePriority(task) {
  const props = task?.properties;
  // #5954: the server serves `properties: null` for a task created without properties: no priority, so P4 ("P4 or
  // none", handle-a-priority-merge-task). Any other non-object stays unreadable.
  if (props === undefined || props === null) return { priority: DEFAULT_PRIORITY };
  if (typeof props !== 'object' || Array.isArray(props)) return { error: 'its properties are not an object' };
  const p = props.priority;
  if (p === undefined || p === null) return { priority: DEFAULT_PRIORITY };
  if (typeof p === 'string' && PRIORITIES.includes(p)) return { priority: p };
  return { error: `properties.priority is ${JSON.stringify(p)}, not one of ${PRIORITIES.join(', ')}` };
}

/**
 * Parse one comment body as a PASSING preflight receipt in the runbook's format (§5), or return null. First line
 * `PROD PREFLIGHT RECEIPT — PASS` (bold allowed); a line `PR: <repo name>#<n> at <40-hex SHA>` (the SHA may be in
 * backticks); each `<migration dir> sha256 <64-hex>` pair anywhere in the body (a `prisma/migrations/…/migration.sql`
 * path and backticks allowed). A quoted receipt is not one: the first line must be the header.
 * A line `Main: <40-hex SHA>` gives `main` (null when there is no such line, '' when it holds no full SHA).
 * Returns `{ repoName, number, sha, main, hashes: Map<dir, sha256> }`.
 */
export function parseReceipt(body) {
  const lines = String(body ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = (lines[0] ?? '').replace(/^[*_#\s]+|[*_\s]+$/g, '');
  if (!/^PROD PREFLIGHT RECEIPT\s*[—–-]+\s*PASS$/.test(first)) return null;
  let pr = null;
  for (const l of lines) {
    const m = /^PR:\s*(\S+)#(\d+)\s+at\s+`?([0-9a-f]+)`?(?:\s|$)/.exec(l);
    if (m) { pr = m; break; }
  }
  if (!pr || !/^[0-9a-f]{40}$/.test(pr[3])) return null;
  // `Main: <SHA of origin/main when the preflight ran>`: null when absent, '' when not a full SHA. Hex in either case
  // is read lower-case; any other spelling of the line (bold, a list marker) is absent, and so HELD, never guessed.
  let main = null;
  for (const l of lines) {
    const m = /^Main:\s*`?([^`\s]*)`?(?:\s|$)/.exec(l);
    if (m) { main = /^[0-9a-f]{40}$/i.test(m[1]) ? m[1].toLowerCase() : ''; break; }
  }
  const hashes = new Map();
  for (const m of String(body).matchAll(/`?(?:prisma\/migrations\/)?(\d{14}_[A-Za-z0-9_-]+)(?:\/migration\.sql)?`?\s+sha256\s+`?([0-9a-f]{64})\b/g)) hashes.set(m[1], m[2]);
  return { repoName: pr[1], number: Number(pr[2]), sha: pr[3], main, hashes };
}

/**
 * The preflight verdict for a migration PR (runbook §6, Xenophon's ruling on #5903); the #5906 push guard calls it too.
 * `p` is `{ repo, number, migrations: Map<dir, sha256 at the PR head>, unverifiable: [path], comments: [{id, url, assoc,
 * body, createdAt}], trees: Map<Main sha, Set<dir>> (main's migration dirs at each receipt's `Main:` SHA),
 * notOnMain: Map<Main sha, compare status> (a `Main:` SHA that is not on main), mainDates: Map<Main sha, committer
 * date> (of a `Main:` SHA on main), mainMigrations: Set<dir> (main's now), now }`. `trees`, `notOnMain` and `mainDates`
 * are required Maps: a caller that leaves one out is refused with a TypeError, never read as "on main" (#6038 BLIND).
 * A `Main:` SHA committed after the receipt was posted is not main when the preflight ran, and is HELD. Main's newer migrations are those on main now and not at the receipt's `Main:` SHA: the PR's own directories
 * are not excused, so a same-named directory main gained since is HELD (#5908 LOCAL F2).
 * Returns `{ migration, receipt, reasons: [{code, detail}] }`; no reasons means the receipt holds.
 */
export function judgePreflight(p) {
  for (const k of ['trees', 'notOnMain', 'mainDates']) if (!(p[k] instanceof Map)) throw new TypeError(`judgePreflight: ${k} must be a Map`);
  const reasons = [];
  const held = (code, detail) => reasons.push({ code, detail });
  const migration = p.migrations.size > 0 || p.unverifiable.length > 0;
  if (!migration) return { migration, receipt: null, reasons };
  for (const path of p.unverifiable) held(HELD.MIGRATION_UNVERIFIABLE, `${path} changes under prisma/migrations/ with no migration.sql at the head to hash: the operator decides`);
  if (p.migrations.size === 0) return { migration, receipt: null, reasons };

  const name = p.repo.split('/')[1];
  const receipts = p.comments
    .filter((c) => TRUSTED_ASSOCIATIONS.has(c.assoc))
    .map((c) => ({ c, r: parseReceipt(c.body) }))
    .filter(({ r }) => r && r.repoName === name && r.number === p.number)
    .sort((a, b) => b.c.id - a.c.id);
  if (receipts.length === 0) {
    held(HELD.PREFLIGHT_NO_RECEIPT, 'a migration PR with no member PASS preflight receipt for this PR');
    return { migration, receipt: null, reasons };
  }

  const problems = ({ c, r }) => {
    const out = [];
    for (const [dir, hash] of p.migrations) {
      const listed = r.hashes.get(dir);
      if (!listed) out.push({ code: HELD.PREFLIGHT_HASH_CHANGED, detail: `${dir} is not listed in the receipt` });
      else if (listed !== hash) out.push({ code: HELD.PREFLIGHT_HASH_CHANGED, detail: `${dir} sha256 is ${hash.slice(0, 12)} at the head, ${listed.slice(0, 12)} in the receipt` });
    }
    for (const dir of r.hashes.keys()) if (!p.migrations.has(dir)) out.push({ code: HELD.PREFLIGHT_HASH_CHANGED, detail: `the receipt lists ${dir}, which the PR no longer adds or changes` });
    const at = Date.parse(c.createdAt ?? '');
    if (!Number.isFinite(at)) out.push({ code: HELD.PREFLIGHT_RECEIPT_STALE, detail: 'the receipt has no readable time' });
    else if (p.now - at > RECEIPT_MAX_AGE_MS) out.push({ code: HELD.PREFLIGHT_RECEIPT_STALE, detail: `the receipt is ${Math.floor((p.now - at) / 3600000)} h old (over 72 h)` });
    const off = r.main ? p.notOnMain.get(r.main) : undefined;
    const then = r.main ? p.trees.get(r.main) : undefined;
    const committed = r.main ? Date.parse(p.mainDates.get(r.main) ?? '') : NaN;
    if (r.main === null) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: 'the receipt has no Main: line (main when the preflight ran)' });
    else if (!r.main) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: "the receipt's Main: line is not a full 40-hex SHA" });
    else if (off) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: `the receipt's Main: ${short(r.main)} is not on main (compare: ${off})` });
    else if (!then || !Number.isFinite(committed)) out.push({ code: HELD.DATA_UNAVAILABLE, detail: `main's migrations or commit date at the receipt's Main: ${short(r.main)} were not read` });
    else if (Number.isFinite(at) && committed > at) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: `the receipt's Main: ${short(r.main)} was committed after the receipt was posted` });
    else {
      const newer = [...p.mainMigrations].filter((d) => !then.has(d)).sort();
      if (newer.length) out.push({ code: HELD.PREFLIGHT_MAIN_MIGRATION, detail: `main gained ${newer.join(', ')} since the receipt: same tables is the operator's call` });
    }
    return out;
  };
  const good = receipts.find((x) => problems(x).length === 0);
  if (good) return { migration, receipt: good.c.url, reasons };
  reasons.push(...problems(receipts[0]));
  return { migration, receipt: null, reasons };
}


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

  // The merge task (#5901): open, carrying the PR, a child of an open child of the build task that is not a seat (the
  // completion task), and created by that completion task's assignee (the completion manager). No title is read.
  const completions = build ? (facts.children ?? []).filter((t) => t.parentTaskId === build.id && OPEN.has(t.status) && !isSeat(t)) : [];
  const completionById = new Map(completions.map((t) => [t.id, t]));
  const candidates = (facts.tasks ?? []).filter((t) => {
    const c = OPEN.has(t.status) ? completionById.get(t.parentTaskId) : undefined;
    return c !== undefined && sameWorker(t.createdBy, c.assignee);
  });
  let merge = null;
  if (build && candidates.length === 0) {
    held(HELD.NO_MERGE_TASK, `no open merge task carrying this PR under an open non-seat child of ${build.handle}, created by that child's assignee`);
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
  const pre = judgePreflight({
    repo: facts.repo, number: facts.number, comments: facts.comments ?? [], now: facts.now,
    migrations: facts.migrations ?? new Map(), unverifiable: facts.unverifiable ?? [],
    trees: facts.receiptTrees ?? new Map(), notOnMain: facts.notOnMain ?? new Map(), mainDates: facts.mainDates ?? new Map(), mainMigrations: facts.mainMigrations ?? new Set(),
  });
  for (const r of pre.reasons) held(r.code, r.detail);
  const { receipt } = pre;
  const migration = pre.migration || (facts.unreadableMigrations?.length ?? 0) > 0;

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

const isSeat = (t) => t.properties !== null && typeof t.properties === 'object' && t.properties['review.slot'] !== undefined;
/** Same worker by id; a missing id is never a match. */
const sameWorker = (a, b) => typeof a?.id === 'string' && a.id !== '' && a.id === b?.id;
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

/** Match the tested result against the push receipt before the recorder can do any writes. */
export function recordInputs(result, receipt, signature) {
  const validSha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
  const validPr = (p) => p && Number.isSafeInteger(p.number) && p.number > 0 && validSha(p.head);
  if (result?.version !== 1 || receipt?.version !== 1 || receipt.verified !== true || result.repo !== receipt.repo ||
      !validSha(result.batchHead) || result.batchHead !== receipt.batchHead || !validSha(result.baseMain) ||
      result.baseMain !== receipt.baseMain ||
      result.suite !== 'PASS' || result.historical !== false || result.diagnostic !== false || !Array.isArray(result.prs) || !result.prs.length ||
      !Array.isArray(receipt.prs) || result.prs.some((p) => !validPr(p)) || receipt.prs.some((p) => !validPr(p)) ||
      !Array.isArray(result.dropped) || result.dropped.some((p) => !p || !Number.isSafeInteger(p.number) || p.number < 1))
    throw new DataError('invalid test result or push receipt');
  const key = (p) => `${p.number}:${p.head}`;
  const left = result.prs.map(key).sort();
  const right = receipt.prs.map(key).sort();
  if (new Set(result.prs.map((p) => p.number)).size !== result.prs.length ||
      new Set(receipt.prs.map((p) => p.number)).size !== receipt.prs.length ||
      left.length !== right.length || left.some((v, i) => v !== right[i]))
    throw new DataError('push receipt PRs do not match test result');
  return { repo: result.repo, head: result.batchHead, suite: result.suite, wallSeconds: result.wallSeconds,
    prs: result.prs.map((p) => p.number), prHeads: Object.fromEntries(result.prs.map((p) => [p.number, p.head])),
    dropped: result.dropped.map((p) => p.number), pushedAt: receipt.pushedAt, signature };
}

/** Find the one open merge task using the same build/completion/creator invariant as list. */
export function resolveRecordTask(run, repo, number, expectedHead, operator) {
  const url = `https://github.com/${repo}/pull/${number}`;
  const page = (args) => {
    const v = runJson(run, 'hadron', ['team', 'task', 'list', ...args, '--limit', '200', '--json']).value;
    if (!Array.isArray(v?.tasks) || v.hasMore !== false) throw new DataError(`task list for #${number} incomplete`);
    return v.tasks;
  };
  const byId = new Map();
  for (const t of [...page(['--ref', url, '--ref-kind', 'pull-request']), ...page(['--source', url])]) {
    if (typeof t?.id !== 'string' || !t.id) throw new DataError(`task identity for #${number} unavailable`);
    byId.set(t.id, t);
  }
  const builds = [];
  for (const t of [...byId.values()].filter((x) => !byId.has(x.parentTaskId))) {
    const ev = runJson(run, 'hadron', ['team', 'events', '--task', t.id, '--type', 'pr.frozen', '--newest', '--limit', '1', '--json']).value;
    if (!Array.isArray(ev?.events)) throw new DataError(`frozen event for #${number} unavailable`);
    const payload = ev.events[0]?.payload;
    if (payload?.pullRequest === url) builds.push({ id: t.id, handle: t.handle, frozenHead: payload.head });
  }
  if (builds.length !== 1 || builds[0].frozenHead !== expectedHead)
    throw new DataError(`build task or frozen head for #${number} is ambiguous`);
  const children = page(['--parent', builds[0].id]);
  const row = classify({ repo, number, operator, buildTasks: builds, children, tasks: [...byId.values()] });
  if (!row.merge) throw new DataError(`open merge task for #${number} cannot be identified`);
  const matches = [...byId.values()].filter((t) => t.handle === row.merge);
  if (matches.length !== 1 || !/^[0-9a-f]{32}$/.test(matches[0].id))
    throw new DataError(`merge task ID for #${number} unavailable`);
  return matches[0].id;
}

/** Record one verified pushed batch. Reads the actual remote before the first write. */
export function recordTrain(run, batch, repo = DEFAULT_REPO) {
  const { head, prs, suite, wallSeconds, dropped, pushedAt, signature, mergeTasks, prHeads } = batch ?? {};
  if (!/^[0-9a-f]{40}$/.test(head ?? '') || !Array.isArray(prs) || !prs.length ||
      prs.some((n) => !Number.isSafeInteger(n) || n < 1) || new Set(prs).size !== prs.length ||
      suite !== 'PASS' || !Number.isFinite(wallSeconds) || wallSeconds < 0 || !Array.isArray(dropped) ||
      dropped.some((n) => !Number.isSafeInteger(n) || n < 1) || (!Number.isFinite(Date.parse(pushedAt ?? '')) || Date.parse(pushedAt) > Date.now()) ||
      typeof signature !== 'string' || !/^— \S[^\n]*$/.test(signature) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
      !mergeTasks || prs.some((n) => !/^(?:AT\d+(?:\.\d+)+|[a-f0-9]{32})$/.test(mergeTasks[n] ?? '')) ||
      !prHeads || prs.some((n) => !/^[0-9a-f]{40}$/.test(prHeads[n] ?? '')))
    throw new DataError('invalid batch result');
  const comparison = runJson(run, 'gh', ['api', `repos/${repo}/compare/${head}...main`]).value;
  if (comparison.behind_by !== 0 || !['ahead', 'identical'].includes(comparison.status))
    throw new DataError('batch head is not proven pushed to main');
  for (const n of prs) {
    const pr = runJson(run, 'gh', ['api', `repos/${repo}/pulls/${n}`]).value;
    if (pr.head?.sha !== prHeads[n]) throw new DataError(`PR #${n} head does not match the batch`);
    if (pr.merged !== true || !/^[0-9a-f]{40}$/.test(pr.merge_commit_sha ?? '')) throw new DataError(`PR #${n} is not merged`);
    const relation = runJson(run, 'gh', ['api', `repos/${repo}/compare/${pr.merge_commit_sha}...${head}`]).value;
    if (relation.behind_by !== 0 || !['ahead', 'identical'].includes(relation.status))
      throw new DataError(`PR #${n} is not in this batch`);
  }
  // Read every comment page before writing; an unavailable page must never look like an empty one.
  const commentPath = (n) => `repos/${repo}/issues/${n}/comments`;
  const prior = new Map(prs.map((n) => [n, runJsonLines(run, 'gh', ['api', commentPath(n), '--paginate', '--jq', '.[] | {body, assoc: .author_association}']).flat()]));
  if ([...prior.values()].some((comments) => comments.some((c) => !c || typeof c.body !== 'string' || typeof c.assoc !== 'string')))
    throw new DataError('batch comment history malformed');
  const marker = `Merge train batch ${head}`;
  // The push timestamp bounds the backwards scan. --before never changes the worker's chat read cursor.
  let before = null;
  let announced = false;
  do {
    const args = ['team', 'chat', 'read', '--limit', '200', '--json'];
    if (before !== null) args.push('--before', String(before));
    const page = runJson(run, 'hadron', args).value;
    if (!Array.isArray(page.messages) || page.readState?.suspectedStale !== false || !Object.hasOwn(page, 'prevBefore') ||
        page.messages.some((m) => !m || typeof m.body !== 'string'))
      throw new DataError('batch chat history unavailable');
    if (page.messages.some((m) => m.body?.startsWith(marker))) announced = true;
    const times = page.messages.map((m) => Date.parse(m.at));
    if (times.some((n) => !Number.isFinite(n))) throw new DataError('batch chat time unavailable');
    const past = times.some((n) => n < Date.parse(pushedAt));
    const next = page.prevBefore ?? null;
    if (next !== null && (!Number.isSafeInteger(next) || next <= 0 || (before !== null && next >= before)))
      throw new DataError('batch chat pagination failed');
    before = announced || past ? null : next;
  } while (before !== null);
  const summary = `${marker}\nSuite: ${suite}; wall time: ${wallSeconds} seconds; dropped: ${dropped.length ? dropped.map((n) => `#${n}`).join(', ') : 'none'}.`;
  for (const n of prs) {
    if (prior.get(n).some((c) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.assoc) && c.body.startsWith(`${marker}\n`) && /\n\n— \S[^\n]*$/.test(c.body))) continue;
    const result = run('gh', ['api', commentPath(n), '--method', 'POST', '-f', `body=${summary}\n\n${signature}`]);
    if (result.code !== 0) throw new DataError(`comment on #${n} failed`);
  }
  if (!announced) {
    const line = `${marker}: ${prs.map((n) => `#${n}`).join(' ')}; suite ${suite}; ${wallSeconds}s; dropped ${dropped.length ? dropped.map((n) => `#${n}`).join(' ') : 'none'}`;
    if (run('hadron', ['team', 'chat', 'post', line]).code !== 0) throw new DataError('batch announcement failed');
  }
  const evidence = `https://github.com/${repo}/commit/${head}`;
  const finishCommands = prs.map((n) => `hadron team task finish ${mergeTasks[n]} --outcome delivered --summary ${head} --evidence ${evidence} --worked-from hrn:node:hadronmemory.com:merge-train-operator-system:tasks:run-a-merge-train`);
  return { head, prs, finishCommands };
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

/** #5954: what a final exit 7 adds to its DATA_UNAVAILABLE detail, so the operator knows to run again. */
const exitNote = (code) => (code === TRANSPORT_EXIT ? ` (transport error after ${READ_TRIES} tries; run again)` : '');

/** #5954: `hadron`'s transport/unavailable exit code (`hadron agentic-usage`), the one code a read is retried on. */
export const TRANSPORT_EXIT = 7;
/** #5954: tries in all for a read that exits {@link TRANSPORT_EXIT}: the first and at most two more. */
export const READ_TRIES = 3;
/** #5954: the fixed wait before each retry. */
export const READ_RETRY_WAIT_MS = 2000;

/** Block for `ms` (the script is synchronous). */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * #5954 — `run`, with a command that exits {@link TRANSPORT_EXIT} run again after `wait(READ_RETRY_WAIT_MS)`, at most
 * {@link READ_TRIES} tries in all; the last answer is returned as it is, so a third 7 still fails the read with its exit
 * code. Every other code is returned at once. Safe only because every command `list` runs is a read (`gh api` GETs,
 * `hadron team task list`, `team events`, `team pr readiness`): a write must never go through this. `build` runs its
 * git commands (worktree, fetch, merge, abort) on the runner it was given, never on this wrapper; its two reads retry:
 * the `gh api pulls/<n>` head read (wrapped where it is made) and the readiness check, which calls `list`.
 */
export function retryingReads(run, wait = sleepSync) {
  return (cmd, args) => {
    let r = run(cmd, args);
    for (let tries = 1; r.code === TRANSPORT_EXIT && tries < READ_TRIES; tries += 1) {
      wait(READ_RETRY_WAIT_MS);
      r = run(cmd, args);
    }
    return r;
  };
}

function runJson(run, cmd, args, { allowCodes = [0] } = {}) {
  const r = run(cmd, args);
  if (!allowCodes.includes(r.code)) throw new DataError(`${cmd} ${args.slice(0, 4).join(' ')} exited ${r.code}${exitNote(r.code)}`);
  try {
    return { code: r.code, value: JSON.parse(r.stdout) };
  } catch {
    throw new DataError(`${cmd} ${args.slice(0, 4).join(' ')} printed no JSON`);
  }
}

/** `gh api … --jq '.[] | …'` prints one JSON value per line. */
function runJsonLines(run, cmd, args) {
  const r = run(cmd, args);
  if (r.code !== 0) throw new DataError(`${cmd} ${args.slice(0, 3).join(' ')} exited ${r.code}${exitNote(r.code)}`);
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
export function collect(run, repo, number, operator, now = Date.now()) {
  const url = `https://github.com/${repo}/pull/${number}`;
  const facts = { repo, number, url, operator: operator ?? null, now, errors: [] };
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
  const entries = step('files', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/pulls/${number}/files?per_page=100`, '--paginate', '--jq', '.[] | {f: .filename, p: .previous_filename, s: .status}']));
  facts.fileEntries = entries?.length;
  facts.comments = step('comments', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/issues/${number}/comments?per_page=100`, '--paginate', '--jq', '.[] | {id, url: .html_url, assoc: .author_association, createdAt: .created_at, body}']));
  collectMigrations(run, repo, facts, entries ?? [], step);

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

/**
 * The migration facts `judgePreflight` needs: the sha256 of each present `migration.sql` the PR adds or changes, at the
 * PR head; the other paths under `prisma/migrations/` (unverifiable); and, when there is a migration, the migration
 * directories on main now and at each member receipt's SHA.
 */
function collectMigrations(run, repo, facts, entries, step) {
  facts.migrations = new Map();
  facts.unverifiable = [];
  facts.unreadableMigrations = [];
  for (const e of entries) {
    for (const path of [e.f, e.p]) {
      if (typeof path !== 'string' || !path.startsWith('prisma/migrations/')) continue;
      const m = MIGRATION_SQL.exec(path);
      if (m && path === e.f && e.s !== 'removed') facts.migrations.set(m[1], null);
      else if (!facts.unverifiable.includes(path)) facts.unverifiable.push(path);
    }
  }
  if (facts.migrations.size === 0) return;
  const head = facts.pr?.head;
  for (const dir of [...facts.migrations.keys()]) {
    const hash = head ? step(`sha256 of ${dir}`, () => {
      const r = runJson(run, 'gh', ['api', `repos/${repo}/contents/prisma/migrations/${dir}/migration.sql?ref=${head}`, '--jq', '{encoding, content}']).value;
      if (r?.encoding !== 'base64' || typeof r.content !== 'string') throw new DataError(`gh api contents of ${dir} gave no base64 content`);
      return createHash('sha256').update(Buffer.from(r.content.replace(/\s/g, ''), 'base64')).digest('hex');
    }) : undefined;
    if (hash) facts.migrations.set(dir, hash);
    else {
      // The PR is HELD DATA_UNAVAILABLE (the step recorded why), and the row still says it carries a migration (#5908 LOCAL F2).
      facts.migrations.delete(dir);
      facts.unreadableMigrations.push(dir);
      if (!head) facts.errors.push(`sha256 of ${dir}: no PR head`);
    }
  }
  const dirs = (ref) => {
    const r = runJson(run, 'gh', ['api', `repos/${repo}/git/trees/${ref}:prisma/migrations`, '--jq', '{truncated, dirs: [.tree[] | select(.type == "tree") | .path]}']).value;
    if (r?.truncated !== false || !Array.isArray(r.dirs)) throw new DataError(`gh api trees of ${ref} is truncated or unreadable`);
    return new Set(r.dirs);
  };
  facts.mainMigrations = step('migrations on main', () => dirs('main'));
  // Main as it stood at each of THIS PR's member receipts: the SHA its `Main:` line records, which must be on main now
  // (compare status behind or identical). A lookup that fails holds only its own receipt (judgePreflight reports it if
  // no other receipt holds), never the whole PR.
  facts.receiptTrees = new Map();
  facts.notOnMain = new Map();
  facts.mainDates = new Map();
  const name = repo.split('/')[1];
  for (const c of facts.comments ?? []) {
    if (!TRUSTED_ASSOCIATIONS.has(c.assoc)) continue;
    const r = parseReceipt(c.body);
    if (!r || r.repoName !== name || r.number !== facts.number || !r.main) continue;
    if (facts.receiptTrees.has(r.main) || facts.notOnMain.has(r.main)) continue;
    try {
      // behind or identical: the merge base IS the `Main:` commit, so its committer date comes with the same read
      const cmp = runJson(run, 'gh', ['api', `repos/${repo}/compare/main...${r.main}`, '--jq', '{status, base: .merge_base_commit.sha, date: .merge_base_commit.commit.committer.date}']).value;
      const status = cmp?.status;
      if (status === 'ahead' || status === 'diverged') facts.notOnMain.set(r.main, status);
      else if ((status === 'behind' || status === 'identical') && cmp.base === r.main) {
        facts.receiptTrees.set(r.main, dirs(r.main));
        if (typeof cmp.date === 'string') facts.mainDates.set(r.main, cmp.date);
      }
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
    }
  }
}

/** `list`: one row per PR. */
export function list(rawRun, { repo = DEFAULT_REPO, prs = [], operator = null, now = Date.now(), wait = sleepSync } = {}) {
  const run = retryingReads(rawRun, wait);
  let numbers = prs;
  if (numbers.length === 0) numbers = openPulls(run, repo).filter((p) => !p.draft).map((p) => p.number);
  return numbers.map((n) => {
    const facts = collect(run, repo, n, operator, now);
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
// build (#5904): the batch, merged in a throwaway worktree
// ---------------------------------------------------------------------------------------------------------------------

/** Why `build` left a PR out of the batch. The rest of the batch continues. */
export const DROP = Object.freeze({
  /** `git merge` stopped on a conflict; the merge was aborted and the worktree is back at the commit before it. */
  CONFLICT: 'CONFLICT',
  NOT_READY: 'NOT_READY',
  ALREADY_INCLUDED: 'ALREADY_INCLUDED',
  /** `git fetch origin pull/<n>/head` failed (no such PR, or the fetch itself). */
  FETCH_FAILED: 'FETCH_FAILED',
  /** GitHub's PR record (head label and SHA, for the merge message) could not be read. */
  PR_UNREADABLE: 'PR_UNREADABLE',
  /** The fetched head is not the head the operator pinned (`<n>@<sha>`), or not the head GitHub reports for the PR. */
  HEAD_MOVED: 'HEAD_MOVED',
});

/**
 * The longest Unix socket path Postgres accepts: `sun_path` is 108 bytes with its NUL (UNIXSOCK_PATH_BUFLEN).
 * A longer TMPDIR fails the suites that start a private cluster under it (`restoreRefusal4118`, `eventKeyRebase4111`
 * through scripts/ops/privateCluster.ts) and the consent rendering test (run-a-merge-train, "A long path breaks Postgres").
 */
export const SOCKET_PATH_MAX_BYTES = 107;
/**
 * What `startPrivateCluster` puts after TMPDIR: `/pgc-<name>-XXXXXX/.s.PGSQL.<port>`, budgeted for a name of up to 12
 * characters (today's are 7: `src4111`, `dst4111`) and a five-digit port.
 */
const SOCKET_SUFFIX = `/pgc-${'n'.repeat(12)}-XXXXXX/.s.PGSQL.65535`;
/** The longest TMPDIR `build` accepts, in bytes (68). */
export const TMPDIR_MAX_BYTES = SOCKET_PATH_MAX_BYTES - Buffer.byteLength(SOCKET_SUFFIX);
/** What `build` built, written in the new worktree's own git dir (never in the merged tree) for `test` and `push`. */
export const BUILD_STATE_FILE = 'merge-train-build.json';

/** `<n>` or `<n>@<40-hex sha>`: a PR, and optionally the head the operator verified (a different fetched head drops it). */
export function parsePrSpec(s) {
  const m = /^([1-9]\d*)(?:@([0-9a-f]{40}))?$/.exec(s ?? '');
  if (!m) throw new UsageError(`not a PR: ${JSON.stringify(s)} (want <n> or <n>@<full sha>)`);
  return { number: Number(m[1]), head: m[2] ?? null };
}

/** Refuse a TMPDIR that is unset, relative, not a directory, or too long for the suite's Postgres sockets. */
export function checkTmpdir(dir) {
  if (typeof dir !== 'string' || dir === '') throw new DataError('TMPDIR is not set: set it to a short directory on disk (not /tmp\'s tmpfs) before build');
  if (!isAbsolute(dir)) throw new DataError(`TMPDIR ${dir} is not an absolute path`);
  let st;
  try { st = statSync(dir); } catch { throw new DataError(`TMPDIR ${dir} does not exist`); }
  if (!st.isDirectory()) throw new DataError(`TMPDIR ${dir} is not a directory`);
  let resolved;
  try { resolved = realpathSync(dir); } catch { throw new DataError(`TMPDIR ${dir} cannot be resolved`); }
  const bytes = Math.max(Buffer.byteLength(dir), Buffer.byteLength(resolved));
  if (bytes > TMPDIR_MAX_BYTES) {
    throw new DataError(`TMPDIR ${dir} is ${bytes} bytes; at most ${TMPDIR_MAX_BYTES} keep the test suite's Postgres socket path within ${SOCKET_PATH_MAX_BYTES} bytes`);
  }
  if (process.platform === 'linux') {
    let fsType;
    try { fsType = statfsSync(resolved).type; } catch { throw new DataError('cannot verify TMPDIR filesystem'); }
    if (fsType === 0x01021994 || fsType === 0x858458f6) throw new DataError('TMPDIR must be on disk, not tmpfs or ramfs');
  }
}

const firstLine = (s) => String(s ?? '').trim().split('\n')[0] || '(no output)';

/**
 * Run git in `dir`; throw a DataError naming `what` on a non-zero exit. Returns trimmed stdout. `where`, when given, is
 * appended as `; <where>` (#5958: a failure inside the scratch worktree names its path, as the merge errors already do).
 */
function gitOk(run, dir, args, what, where = null) {
  const r = run('git', ['-C', dir, ...args]);
  if (r.code !== 0) throw new DataError(`${what}: git ${args[0]} exited ${r.code}: ${firstLine(r.stderr)}${where ? `; ${where}` : ''}`);
  return r.stdout.trim();
}

/**
 * #5958: after a failed `git worktree add` of `worktree` (a directory this invocation just made with mkdtemp), remove it
 * only when that is provably safe: git does not list it as a worktree of `repoDir` AND it is empty, removed with
 * `rmdir`, which itself refuses a directory that is not empty. Anything else is preserved: a registered worktree, a
 * directory with content, or a state that could not be read. Returns the sentence the build's error carries.
 */
function settleFailedAdd(run, repoDir, worktree) {
  const q = shellQuote(worktree);
  const removeWt = `git -C ${shellQuote(repoDir)} worktree remove --force ${q}`;
  const keep = (why, how) => `left ${worktree} in place (${why}); this build created it and nothing else will remove it: ${how}`;
  // NUL-delimited (#6098 blind P2): a path with a newline, or one git would C-quote, still compares byte for byte.
  const list = run('git', ['-C', repoDir, 'worktree', 'list', '--porcelain', '-z']);
  if (list.code !== 0) return keep(`could not check whether git registered it: git worktree list exited ${list.code}`, `check \`git -C ${shellQuote(repoDir)} worktree list\`, then \`${removeWt}\` or \`rmdir ${q}\``);
  let real = worktree;
  try { real = realpathSync(worktree); } catch { /* compare the path as given */ }
  const listed = parseWorktreeListZ(list.stdout);
  if (listed === null) return keep('could not check whether git registered it: git worktree list gave an unreadable listing', `check \`git -C ${shellQuote(repoDir)} worktree list\`, then \`${removeWt}\` or \`rmdir ${q}\``);
  if (listed.includes(worktree) || listed.includes(real)) return keep('git registered it', `\`${removeWt}\``);
  let entries;
  try { entries = readdirSync(worktree); } catch (e) { return keep(`could not read it: ${e.code ?? 'error'}`, `\`rmdir ${q}\` once it is safe`); }
  if (entries.length !== 0) return keep('not empty', `inspect it, then \`rm -r ${q}\``);
  try { rmdirSync(worktree); } catch (e) { return keep(`could not remove it: ${e.code ?? 'error'}`, `\`rmdir ${q}\``); }
  return `removed the empty scratch directory ${worktree}`;
}

/**
 * The worktree paths in `git worktree list --porcelain -z` output, or null when the output is not that format (#6098
 * blind delta): records of NUL-terminated fields, each record ended by an empty field, each first field
 * `worktree <absolute path>` and no later field a `worktree` one (#6098 blind delta 2), at least one record (the main worktree). A listing git could only have truncated or
 * garbled is never read as "not registered"; the caller then keeps the directory.
 */
export function parseWorktreeListZ(out) {
  if (typeof out !== 'string' || !out.endsWith('\0\0')) return null;
  const records = out.slice(0, -2).split('\0\0');
  const paths = [];
  for (const rec of records) {
    const [first, ...rest] = rec.split('\0');
    if (!first.startsWith('worktree /') || first.length <= 'worktree /'.length) return null;
    // A later `worktree` field is a lost record separator: the record it starts would be read as part of this one.
    if (rest.some((f) => f === '' || f.startsWith('worktree'))) return null;
    paths.push(first.slice('worktree '.length));
  }
  return paths;
}

/** A POSIX shell word for `s`: single-quoted, each `'` written as `'\\''`, so a printed command can be pasted as is. */
export function shellQuote(s) {
  return `'${String(s).replaceAll("'", "'\\''")}'`;
}

/**
 * `build`: a NEW worktree (mkdtemp under TMPDIR, so never one it did not create) detached at fresh `origin/main` (or
 * `base`), then for each PR in order: fetch `pull/<n>/head`, check it is the head pinned and the head GitHub reports,
 * and `git merge --no-ff` it with `Merge pull request #<n> from <owner>/<head ref>`. A conflict is aborted and dropped;
 * any other git failure stops the build. It never pushes. Returns (and records in the worktree's git dir)
 * `{ repo, base, head, worktree, merged: [{number, head, ref, commit}], dropped: [{number, reason, detail}], builtAt }`.
 */
export function build(run, { repo = DEFAULT_REPO, repoDir = process.cwd(), tmpdir, base = null, prs = [], now = new Date(), operator = null, historical = false, diagnostic = false, wait = sleepSync, checkReady = (r, repoName, n, who) => list(r, { repo: repoName, prs: [n], operator: who })[0] } = {}) {
  if (historical && !base) throw new UsageError('historical build requires an explicit base');
  if (diagnostic && !base) throw new UsageError('diagnostic rebuild requires the original base');
  if (!historical && !diagnostic && base) throw new UsageError('--base is only allowed for a historical build');
  if (!historical && !operator) throw new UsageError('live build requires --operator');
  if (prs.length === 0 && !diagnostic) throw new UsageError('build needs at least one PR');
  checkTmpdir(tmpdir);
  let baseSha;
  if (base) {
    baseSha = gitOk(run, repoDir, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], `base ${base} is not a commit here`);
  } else {
    gitOk(run, repoDir, ['fetch', '--no-tags', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 'fetching origin main');
    baseSha = gitOk(run, repoDir, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], 'reading origin/main');
  }

  const worktree = mkdtempSync(join(tmpdir, 'mt-'));
  const add = run('git', ['-C', repoDir, 'worktree', 'add', '--detach', '--quiet', worktree, baseSha]);
  if (add.code !== 0) {
    throw new DataError(`adding the worktree ${worktree}: git worktree exited ${add.code}: ${firstLine(add.stderr)}; ${settleFailedAdd(run, repoDir, worktree)}`);
  }
  const wt = (args, what) => gitOk(run, worktree, args, what, `worktree ${worktree}`);

  const merged = [];
  const dropped = [];
  const drop = (number, reason, detail) => dropped.push({ number, reason, detail });
  for (const { number: n, head: pinned } of prs) {
    const fetch = run('git', ['-C', worktree, 'fetch', '--no-tags', '--quiet', 'origin', `refs/pull/${n}/head`]);
    if (fetch.code !== 0) { drop(n, DROP.FETCH_FAILED, `git fetch origin pull/${n}/head: ${firstLine(fetch.stderr)}`); continue; }
    const fetched = wt(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], `reading the fetched head of #${n}`);

    let info;
    try {
      // #5954: a read, so it retries an exit 7 like `list`'s reads (and the "after 3 tries" note is true); git never does.
      info = runJson(retryingReads(run, wait), 'gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '{label: .head.label, head: .head.sha}']).value;
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
      drop(n, DROP.PR_UNREADABLE, e.message);
      continue;
    }
    if (typeof info?.label !== 'string' || !info.label.includes(':') || typeof info.head !== 'string') {
      drop(n, DROP.PR_UNREADABLE, `gh api pulls/${n} gave no head label and SHA`);
      continue;
    }
    if (pinned && fetched !== pinned) { drop(n, DROP.HEAD_MOVED, `pull/${n}/head is ${short(fetched)}, not the pinned ${short(pinned)}`); continue; }
    if (info.head !== fetched) { drop(n, DROP.HEAD_MOVED, `GitHub reports head ${short(info.head)}, pull/${n}/head fetched ${short(fetched)}`); continue; }

    if (!historical) {
      let ready;
      try { ready = checkReady(run, repo, n, operator); }
      catch (e) { drop(n, DROP.NOT_READY, `readiness unavailable: ${e.message}`); continue; }
      if (ready?.status !== 'ELIGIBLE') { drop(n, DROP.NOT_READY, 'PR is not eligible at build time'); continue; }
      if (ready.head !== fetched) { drop(n, DROP.HEAD_MOVED, 'readiness was checked at a different head'); continue; }
    }

    const ref = info.label.replace(':', '/');
    const before = wt(['rev-parse', 'HEAD'], 'reading HEAD');
    const ancestor = run('git', ['-C', worktree, 'merge-base', '--is-ancestor', fetched, before]);
    if (ancestor.code === 0) { drop(n, DROP.ALREADY_INCLUDED, 'PR head is already an ancestor of the batch'); continue; }
    if (ancestor.code !== 1) throw new DataError(`checking ancestry of #${n} failed (exit ${ancestor.code}); worktree ${worktree}`);
    const m = run('git', ['-C', worktree, 'merge', '--no-ff', '--no-edit', '-m', `Merge pull request #${n} from ${ref}`, fetched]);
    if (m.code === 0) {
      const commit = wt(['rev-parse', 'HEAD'], 'reading HEAD');
      const parents = wt(['show', '-s', '--format=%P', commit], `reading #${n}'s merge parents`).split(' ');
      if (parents.length !== 2 || parents[0] !== before || parents[1] !== fetched) {
        throw new DataError(`merge of #${n} did not create the expected merge commit; worktree ${worktree}`);
      }
      merged.push({ number: n, head: fetched, ref, commit });
      continue;
    }
    // MERGE_HEAD is necessary but not sufficient: a failed commit hook can leave it with no unresolved files.
    if (run('git', ['-C', worktree, 'rev-parse', '--quiet', '--verify', 'MERGE_HEAD']).code !== 0) {
      throw new DataError(`git merge of #${n} failed without a conflict (exit ${m.code}): ${firstLine(m.stderr || m.stdout)}; worktree ${worktree}`);
    }
    const files = wt(['diff', '--name-only', '--diff-filter=U'], `listing #${n}'s conflicts`).split('\n').filter(Boolean);
    if (files.length === 0) throw new DataError(`git merge of #${n} failed without a conflict (exit ${m.code}): ${firstLine(m.stderr || m.stdout)}; worktree ${worktree}`);
    wt(['merge', '--abort'], `aborting #${n}'s merge`);
    if (wt(['rev-parse', 'HEAD'], 'reading HEAD') !== before || wt(['status', '--porcelain'], 'reading the worktree status') !== '') {
      throw new DataError(`aborting #${n}'s merge did not restore ${short(before)} cleanly; worktree ${worktree}`);
    }
    drop(n, DROP.CONFLICT, `conflicts in ${files.length ? files.join(', ') : '(no file listed)'}`);
  }

  const result = { repo, base: baseSha, head: wt(['rev-parse', 'HEAD'], 'reading HEAD'), worktree, merged, dropped, historical, diagnostic, builtAt: now.toISOString() };
  writeFileSync(join(wt(['rev-parse', '--absolute-git-dir'], 'reading the worktree git dir'), BUILD_STATE_FILE), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

function renderBuild(b) {
  const lines = [`worktree ${b.worktree}`, `base ${b.base}`, `batch head ${b.head}`, `historical: ${b.historical ? "yes (dry run only)" : "no"}`];
  lines.push(`merged: ${b.merged.length ? b.merged.map((m) => `#${m.number}`).join(' ') : '(none)'}`);
  if (b.dropped.length === 0) lines.push('dropped: (none)');
  for (const d of b.dropped) lines.push(`dropped: #${d.number} ${d.reason}: ${d.detail}`);
  lines.push('nothing was pushed');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, json: false, prs: [], specs: [], operator: null, repo: DEFAULT_REPO, base: null, historical: false, noPush: false, worktree: null, workers: null, testSlot: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') opts.json = true;
    else if (a === '--pr' && command === 'list') opts.prs.push(positiveInt(rest[++i], '--pr'));
    else if (a === '--operator') opts.operator = required(rest[++i], '--operator');
    else if (a === '--repo' && !['test', 'push'].includes(command)) opts.repo = required(rest[++i], '--repo');
    else if (command === 'record' && a === '--result') opts.result = required(rest[++i], '--result');
    else if (command === 'record' && a === '--signature') opts.signature = required(rest[++i], '--signature');
    else if (['test', 'push'].includes(command) && a === '--worktree') opts.worktree = required(rest[++i], '--worktree');
    else if (command === 'push' && ['--push', '--no-push', '--verify-only'].includes(a)) {
      if (opts.pushMode && opts.pushMode !== a) throw new UsageError('push modes are mutually exclusive');
      opts.pushMode = a;
    }
    else if (command === 'test' && a === '--workers') opts.workers = positiveInt(rest[++i], '--workers');
    else if (command === 'test' && a === '--test-slot') opts.testSlot = true;
    else if (command === 'build' && a === '--base') opts.base = required(rest[++i], '--base');
    else if (command === 'build' && a === '--no-push') opts.noPush = true;
    else if (command === 'build' && a === '--historical') opts.historical = true;
    else if (command === 'build' && a === '--push') throw new UsageError('build never pushes: push is its own command');
    else if (command === 'build' && !a.startsWith('--')) opts.specs.push(parsePrSpec(a));
    else throw new UsageError(`unknown argument: ${a}`);
  }
  if (command === 'build' && opts.specs.length === 0) throw new UsageError('build needs at least one PR');
  if (command === 'build' && opts.historical && (!opts.base || !opts.noPush)) throw new UsageError('--historical requires --base and --no-push');
  if (command === 'build' && !opts.historical && opts.base) throw new UsageError('--base is only allowed for a historical build');
  if (command === 'build' && !opts.historical && !opts.operator) throw new UsageError('live build requires --operator');
  if (['test', 'push'].includes(command) && !opts.worktree) throw new UsageError(`${command} requires --worktree`);
  return opts;
}

class UsageError extends Error {}
const required = (v, flag) => { if (!v || v.startsWith('--')) throw new UsageError(`${flag} needs a value`); return v; };
const positiveInt = (v, flag) => { if (!/^[1-9]\d*$/.test(v ?? '')) throw new UsageError(`${flag} needs a PR number`); return Number(v); };

const COMMANDS = {
  record: (run, opts) => {
    if (!opts.result || !opts.signature) throw new DataError('record requires --result and --signature');
    let result, receipt;
    try {
      result = JSON.parse(readFileSync(opts.result, 'utf8'));
      receipt = JSON.parse(readFileSync(join(dirname(opts.result), 'merge-train-push.json'), 'utf8'));
    } catch { throw new DataError('cannot read test result and push receipt'); }
    const batch = recordInputs(result, receipt, opts.signature);
    if (batch.repo !== opts.repo) throw new DataError('result repository does not match --repo');
    const session = runJson(run, 'hadron', ['team', 'session', 'whoami', '--check', '--json']).value;
    if (session?.checked !== true || session?.active !== true || typeof session?.workerName !== 'string' || !session.workerName.trim() ||
        typeof session?.workerId !== 'string' || !session.workerId ||
        (opts.operator && opts.operator.toLowerCase() !== session.workerName.toLowerCase()))
      throw new DataError('bound operator session unavailable or mismatched');
    // #6179: the session supplies the worker ID; the server's worker read supplies
    // its canonical URN and portal URL. Do not derive identity from the display name.
    const worker = runJson(run, 'hadron', ['team', 'worker', 'get', session.workerId, '--json']).value;
    const signature = /^— \[[^\]\r\n]+\]\(([^()\s]+)\) · \S[^\r\n]*$/.exec(opts.signature);
    if (worker?.id !== session.workerId || typeof worker?.urn !== 'string' || !worker.urn.startsWith('hrn:worker:') ||
        typeof worker.portalUrl !== 'string' || !signature || signature[1] !== worker.portalUrl)
      throw new DataError('signature does not identify the bound worker');
    let target;
    try { target = new URL(worker.portalUrl); } catch { throw new DataError('bound worker URL unavailable'); }
    let path;
    try { path = decodeURIComponent(target.pathname); } catch { throw new DataError('bound worker URL unavailable'); }
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password || target.search || target.hash ||
        path !== `/app/u/${worker.urn}`)
      throw new DataError('bound worker URL does not match worker URN');
    batch.mergeTasks = Object.fromEntries(batch.prs.map((n) => [n, resolveRecordTask(run, batch.repo, n, batch.prHeads[n], session.workerName)]));
    return recordTrain(run, batch, batch.repo).finishCommands.join('\n');
  },
  list: (run, opts) => {
    const rows = list(run, opts);
    const plan = planTrain(rows);
    return opts.json ? JSON.stringify({ rows, train: plan, blockedWindow: BLOCKED_WINDOW }, null, 2) : render(rows, plan);
  },
  build: (run, opts, { cwd, env, checkReady }) => {
    const b = build(run, { repo: opts.repo, repoDir: cwd, tmpdir: env.TMPDIR, base: opts.base, prs: opts.specs, operator: opts.operator, historical: opts.historical, checkReady });
    return opts.json ? JSON.stringify(b, null, 2) : renderBuild(b);
  },
};

export const USAGE = [
  'usage: node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--repo <owner/name>] [--json]',
  '       node scripts/merge-train.mjs push --worktree <absolute path> --operator <worker> [--push|--no-push|--verify-only]',
  `       TMPDIR=<short on-disk dir, at most ${TMPDIR_MAX_BYTES} bytes> node scripts/merge-train.mjs build <n>[@<full sha>]... --operator <worker> [--repo <owner/name>] [--json]\n       historical: build <n>... --historical --base <commit> --no-push`,
  '       node scripts/merge-train.mjs test --worktree <absolute path> [--operator <worker>] [--workers <1-12>] [--test-slot]',
  '       node scripts/merge-train.mjs record --result <path> --signature <signed operator> [--repo <owner/name>]',
].join('\n');

export const HELP = [
  USAGE,
  '',
  'record reads the test result and merge-train-push.json in the same git directory, verifies the batch on main, posts the',
  'per-PR receipts and one batch message, then prints task-finish commands. --signature must be a single line',
  '— [name, role](worker portal URL) · model, linking to the current bound worker’s server-provided URL.',
  '',
  'Operator preconditions: origin names the batch repository; the local checkout/test receipts are operator-controlled.',
  'Invoke the canonical script path. --verify-only checks an already-published batch and reconstructs its receipt without pushing.',
  '',
  'A migration PR boards only on a member PASS receipt for it whose hashes match the head. Main at the receipt is the',
  'SHA its "Main:" line records, which must be a full SHA on main now; a migration on main now and not at that SHA is',
  'HELD (PREFLIGHT_MAIN_MIGRATION). A receipt with no such line, or one whose SHA is not on main, is HELD',
  '(PREFLIGHT_MAIN_SHA_INVALID), and so is one whose SHA was committed after the receipt was posted. Whether a newer',
  'migration on main touches the same tables is the operator\'s call. Residual: the Main: line is what the receipt',
  'says; an edit that moves it to another main commit made before the receipt was posted is not detected.',

].join('\n');

/** Run the command line; returns the exit code. */
export function main(argv, { run = spawnRunner, out = console.log, err = console.error, cwd = process.cwd(), env = process.env, checkReady } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`${e.message}\n${USAGE}`);
    return 2;
  }
  const command = COMMANDS[opts.command];
  if (opts.command === '--help' || opts.command === 'help') { out(HELP); return 0; }
  if (opts.command === 'push') {
    const args = [fileURLToPath(new URL('./merge-train-push.mjs', import.meta.url)), '--worktree', opts.worktree];
    if (opts.operator) args.push('--operator', opts.operator);
    args.push(opts.pushMode ?? '--no-push');
    const result = run(process.execPath, args);
    if (result.stdout) out(result.stdout.trimEnd());
    if (result.stderr) err(result.stderr.trimEnd());
    return result.code;
  }
  if (opts.command === 'test') {
    const args = [fileURLToPath(new URL('./merge-train-test.mjs', import.meta.url)), '--worktree', opts.worktree];
    if (opts.operator) args.push('--operator', opts.operator);
    if (opts.workers !== null) args.push('--workers', String(opts.workers));
    if (opts.testSlot) args.push('--test-slot');
    const result = run(process.execPath, args);
    if (result.stdout) out(result.stdout.trimEnd());
    if (result.stderr) err(result.stderr.trimEnd());
    return result.code;
  }
  if (!command) { err(USAGE); return 2; }
  try {
    out(command(run, opts, { cwd, env, checkReady }));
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
