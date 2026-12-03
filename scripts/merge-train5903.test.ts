/**
 * hadron-server#5903 (slice 1 of #5901): `merge-train list`, the merge task and its priority, the train plan.
 *
 * Holger's rulings of 2026-12-02 (#5901 comment 7341481885) removed the merge-time markers: a task asks for a result,
 * not how to merge it. What `list` reads instead: the PR, the build task's frozen head, its seats and the build
 * assignee's `pr.ready` at the head, the open MERGE task (a child of the completion task, assigned to the operator) and
 * its `properties.priority`, and for a migration PR Hugo's preflight receipt at the head.
 *
 * Every test drives the script through its injectable runner with fake `gh` and `hadron` output shaped like the live
 * output it was confirmed against on 2026-12-02 (hadron-server#5860 and its build task AT0.12170.1; task JSON from
 * AT46.1.8; Hugo's receipt on hadron-server#5833). Each HELD reason has a named test below; removing its check turns that
 * test red (the mutant list is in the PR).
 */
import { createHash } from 'node:crypto';
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'hadron-memory/hadron-server';
const N = 5999;
const URL = `https://github.com/${REPO}/pull/${N}`;
const HEAD = '7e25dab02fbdcac6f207b2cc62ea6ea45ea46581';
const OLD = 'd8ff6eac3750f4e0a242cab96c5df12f07e0c2d5';
const BUILD = '01a2327678377e05a0018dbf12c03953';
const COMPLETION = '01a234aadc3277d0bc35bdd5042afa49';
const MERGE = '01a234aadc3277d0bc35bdd5042a0001';
const RECEIPT_ID = 7400000001;
const RECEIPT_URL = `${URL}#issuecomment-${RECEIPT_ID}`;
const DIR = '20261202000000_x';
const MIGRATION = `prisma/migrations/${DIR}/migration.sql`;
const SQL = 'ALTER TABLE nodes ADD CONSTRAINT x CHECK (true);\n';
const SQL_HASH = createHash('sha256').update(SQL).digest('hex');
/** A receipt's SHA: an earlier head of the PR, where Hugo ran it. */
const RECEIPT_SHA = 'aaaabbbbccccddddeeeeffff0000111122223333';
/** Main as it stood when the preflight ran: the receipt's `Main:` line (#5908 gate Q2). */
const MAIN_SHA = '9999888877776666555544443333222211110000';
const NOW = Date.parse('2026-12-02T10:00:00Z');

type Comment = { id: number; assoc: string; body: string; url?: string; createdAt?: string };
type Task = Record<string, unknown>;

/** The live world one PR sees: everything the fake runner answers from. */
interface World {
  pr: { draft: boolean; head: string; ref: string; state: string | null; prState?: string | null };
  /** The files endpoint's entries: the current path and, for a rename, the path it had before. */
  files: { f: string; p?: string | null; s?: string }[];
  /** migration.sql content per dir at the PR head */
  sql: Record<string, string>;
  /** migration dirs on main now, and at each receipt's Main: SHA */
  trees: Record<string, string[]>;
  /** the committer date of a Main: SHA, as compare's merge_base_commit gives it (default: before every receipt here) */
  mainDates?: Record<string, string | null>;
  /** compare's merge_base_commit.sha for a Main: SHA, when it is not that SHA itself */
  compareBase?: Record<string, string>;
  /** how each receipt's main SHA compares to main now (`gh api repos/…/compare/main...<sha>`): behind or identical = on main */
  onMain: Record<string, string>;
  /** the contents API's answer for a file over 1 MB, and a tree listing cut short */
  bigFile?: boolean;
  treeTruncated?: boolean;
  taskListCode?: number;
  childrenHasMore?: boolean;
  comments: Comment[];
  /** Every task; `via` says how the PR is attached: 'ref' (a pull-request reference), 'source', or 'none'. */
  tasks: Task[];
  hasMore: boolean;
  /** pr.frozen events per task id, newest first. */
  frozen: Record<string, { head: string; pullRequest: string }[]>;
  readiness: unknown;
  readinessCode: number;
  readyHeads: string[];
  fail: Set<string>;
}

function buildTask(over: Partial<Task> = {}): Task {
  return { id: BUILD, handle: 'AT0.1', parentTaskId: '01a2327670000000000000000000parent', status: 'STARTED', title: 'Build hadron-server#5999', assignee: { name: 'Braxton' }, via: 'ref', createdAt: '2026-12-02T08:00:00.000Z', properties: {}, ...over };
}
/** Live shape (AT0.11999.14, hadron-server#5773): the PR is the completion task's source, with no pull-request reference. */
function completionTask(over: Partial<Task> = {}): Task {
  return { id: COMPLETION, handle: 'AT0.1.9', parentTaskId: BUILD, status: 'STARTED', title: 'Deliver #5999', assignee: { id: 'w-zora', name: 'Zora' }, via: 'source', createdAt: '2026-12-02T09:00:00.000Z', properties: {}, ...over };
}
function mergeTask(over: Partial<Task> = {}): Task {
  return { id: MERGE, handle: 'AT0.1.9.1', parentTaskId: COMPLETION, status: 'PENDING', title: 'Merge #5999', assignee: { name: 'Xan' }, createdBy: { id: 'w-zora', name: 'Zora' }, via: 'ref', createdAt: '2026-12-02T09:10:00.000Z', properties: { priority: 'P3' }, ...over };
}
function seatTask(over: Partial<Task> = {}): Task {
  return { id: '01a2300000000000000000000000seat', handle: 'AT0.1.1', parentTaskId: BUILD, status: 'FINISHED', title: `#${N} LOCAL at ${HEAD.slice(0, 8)}`, assignee: { name: 'Dorian' }, via: 'ref', createdAt: '2026-12-02T08:30:00.000Z', properties: { 'review.slot': 'local' }, ...over };
}

function eligibleWorld(): World {
  return {
    pr: { draft: false, head: HEAD, ref: 'braxton/5999-x', state: 'clean', prState: 'open' },
    files: [{ f: 'src/lib/x.ts', p: null, s: 'modified' }],
    sql: { [DIR]: SQL },
    trees: { main: ['20261101000000_old'], [MAIN_SHA]: ['20261101000000_old'] },
    onMain: { [MAIN_SHA]: 'behind' },
    comments: [{ id: 1, assoc: 'MEMBER', body: `**Fix head (frozen): \`${HEAD}\`**` }],
    tasks: [buildTask(), seatTask(), completionTask(), mergeTask()],
    hasMore: false,
    frozen: { [BUILD]: [{ head: HEAD, pullRequest: URL }] },
    readiness: { ready: true, head: HEAD, slots: [{ slot: 'local', currentTaskId: '01a2300000000000000000000000seat', state: 'FINISHED', verdict: 'APPROVE', head: HEAD, counts: true }] },
    readinessCode: 0,
    readyHeads: [HEAD],
    fail: new Set(),
  };
}

const strip = ({ via: _v, ...t }: Task) => t;

/** The fake runner: answers each command the script runs from `w`, and records every call. */
function runnerFor(w: World) {
  const calls: string[][] = [];
  const ok = (stdout: string, code = 0) => ({ code, stdout, stderr: '' });
  const lines = (xs: unknown[]) => ok(xs.map((x) => JSON.stringify(x)).join('\n'));
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const line = `${cmd} ${args.join(' ')}`;
    for (const f of w.fail) if (line.includes(f)) return { code: 1, stdout: '', stderr: 'boom' };
    if (cmd === 'gh') {
      const path = args[1];
      if (path === `repos/${REPO}/pulls?state=open&per_page=100`) return lines([{ number: N, draft: w.pr.draft }]);
      if (path === `repos/${REPO}/pulls/${N}`) return ok(JSON.stringify(w.pr));
      if (path === `repos/${REPO}/pulls/${N}/files?per_page=100`) return lines(w.files);
      if (path === `repos/${REPO}/issues/${N}/comments?per_page=100`) return lines(w.comments.map((c) => ({ url: `${URL}#issuecomment-${c.id}`, createdAt: '2026-12-02T08:00:00Z', ...c })));
      const content = /^repos\/[^/]+\/[^/]+\/contents\/prisma\/migrations\/([^/]+)\/migration\.sql\?ref=([0-9a-f]{40})$/.exec(path);
      if (content && w.bigFile) return ok(JSON.stringify({ encoding: 'none', content: '' }));
      if (content && content[2] === w.pr.head && w.sql[content[1]] !== undefined) return ok(JSON.stringify({ encoding: 'base64', content: Buffer.from(w.sql[content[1]]).toString('base64').replace(/(.{60})/g, '$1\n') }));
      const compare = /^repos\/[^/]+\/[^/]+\/compare\/main\.\.\.([0-9a-f]{40})$/.exec(path);
      // as gh prints it: a --jq that yields a bare string prints it raw, unquoted (live on hadron-server#5833)
      if (compare && w.onMain[compare[1]] !== undefined) {
        if (!args[3].startsWith('{status')) return ok(w.onMain[compare[1]]);
        const date = w.mainDates && compare[1] in w.mainDates ? w.mainDates[compare[1]] : '2026-11-01T00:00:00Z';
        return ok(JSON.stringify({ status: w.onMain[compare[1]], base: w.compareBase?.[compare[1]] ?? compare[1], date }));
      }
      const tree = /^repos\/[^/]+\/[^/]+\/git\/trees\/([^:]+):prisma\/migrations$/.exec(path);
      if (tree && w.trees[tree[1]]) return ok(JSON.stringify({ truncated: w.treeTruncated === true, dirs: w.trees[tree[1]] }));
    }
    if (cmd === 'hadron' && args[1] === 'task' && args[2] === 'list') {
      const page = (tasks: Task[], hasMore: boolean, code = 0) => ok(JSON.stringify({ tasks: tasks.map(strip), total: tasks.length, hasMore }), code);
      if (args.includes('--parent')) {
        const parent = args[args.indexOf('--parent') + 1];
        return page(w.tasks.filter((t) => t.parentTaskId === parent), w.childrenHasMore ?? false);
      }
      if (args.includes('--ref')) return page(w.tasks.filter((t) => t.via === 'ref'), w.hasMore, w.taskListCode ?? 0);
      if (args.includes('--source')) return page(w.tasks.filter((t) => t.via === 'source'), false);
    }
    if (cmd === 'hadron' && args[1] === 'events') {
      const task = args[args.indexOf('--task') + 1];
      const type = args[args.indexOf('--type') + 1];
      if (type === 'pr.frozen') return ok(JSON.stringify({ events: (w.frozen[task] ?? []).map((payload) => ({ type, taskId: task, payload })), hasMore: false }));
      if (type === 'pr.ready') return ok(JSON.stringify({ events: task === BUILD ? w.readyHeads.map((head) => ({ type, taskId: task, actor: { name: 'Braxton' }, payload: { head } })) : [], hasMore: false }));
    }
    if (cmd === 'hadron' && args[1] === 'pr' && args[2] === 'readiness') return ok(JSON.stringify(w.readiness), w.readinessCode);
    throw new Error(`unexpected command: ${line}`);
  };
  return { run, calls };
}

function listOne(w: World, operator: string | null = 'Xan') {
  const { run, calls } = runnerFor(w);
  const rows = train.list(run, { repo: REPO, prs: [N], operator, now: NOW });
  return { row: rows[0], calls };
}
const codes = (row: { reasons: { code: string }[] }) => row.reasons.map((r) => r.code);

/** Hugo's receipt, in the runbook's format (ops:alpha:prod-preflight-receipts §5), as posted on hadron-server#5833. */
const receipt = (sha: string, { verdict = 'PASS', pr = `hadron-server#${N}`, hashes = `${DIR} sha256 ${SQL_HASH}`, main = MAIN_SHA as string | null } = {}) => [
  `**PROD PREFLIGHT RECEIPT — ${verdict}**`,
  `PR: ${pr} at ${sha}`,
  ...(main === null ? [] : [`Main: ${main}`]),
  `Migrations: ${hashes} (recomputed from the head)`,
  'Mode: A (app user, session read-only, scanned)',
  'Result: no exception.',
].join('\n');

describe('#5903 merge-train list: ELIGIBLE only when every fact is present', () => {
  it('a PR frozen, READY, ready-called, with the operator\'s open merge task, is ELIGIBLE', () => {
    const { row } = listOne(eligibleWorld());
    expect(row.reasons).toEqual([]);
    expect(row.status).toBe('ELIGIBLE');
    expect(row.build).toBe('AT0.1');
    expect(row.completion).toBe('AT0.1.9');
    expect(row.merge).toBe('AT0.1.9.1');
    expect(row.priority).toBe('P3');
    expect(row.migration).toBe(false);
    expect(row.receipt).toBeNull();
    expect(row.seats).toEqual([{ slot: 'local', verdict: 'APPROVE', state: 'FINISHED', task: '01a2300000000000000000000000seat', head: HEAD, counts: true }]);
  });

  it('the text output prints the merge task, its priority and the seats at the head', () => {
    const { run } = runnerFor(eligibleWorld());
    const out: string[] = [];
    expect(train.main(['list', '--pr', String(N), '--operator', 'Xan'], { run, out: (x: string) => out.push(x), err: () => {} })).toBe(0);
    expect(out[0]).toContain('merge AT0.1.9.1 P3');
    expect(out[0]).toContain('seats: local=APPROVE (01a2300000000000000000000000seat, counts)');
    expect(out[0]).toContain(`next train: #${N}`);
  });

  it('without --pr it lists the open non-draft PRs', () => {
    const w = eligibleWorld();
    expect(train.list(runnerFor(w).run, { repo: REPO, operator: 'Xan' }).map((r: { number: number }) => r.number)).toEqual([N]);
    w.pr.draft = true;
    expect(train.list(runnerFor(w).run, { repo: REPO, operator: 'Xan' })).toEqual([]);
  });

  it('there are no marker lines any more: a merge-hold line in a comment or task holds nothing (Holger\'s rulings)', () => {
    const w = eligibleWorld();
    w.comments.push({ id: 2, assoc: 'MEMBER', body: 'merge-hold: release order' });
    w.tasks = [buildTask(), seatTask(), completionTask(), mergeTask({ description: 'merge-window: not 15-27\nmerge-hold: x' })];
    expect(codes(listOne(w).row)).toEqual([]);
    expect(train.parseMarkers).toBeUndefined();
  });
});

describe('#5903 merge-train list: each HELD reason', () => {
  it('DRAFT', () => {
    const w = eligibleWorld(); w.pr.draft = true;
    expect(codes(listOne(w).row)).toContain('DRAFT');
  });

  it('CONFLICTING: mergeable_state dirty', () => {
    const w = eligibleWorld(); w.pr.state = 'dirty';
    expect(codes(listOne(w).row)).toEqual(['CONFLICTING']);
  });

  it('NOT_CLEAN: every mergeable_state but clean, dirty and unknown', () => {
    for (const state of ['blocked', 'unstable', 'behind', 'has_hooks', 'draft', 'whatever']) {
      const w = eligibleWorld(); w.pr.state = state;
      expect(codes(listOne(w).row)).toEqual(['NOT_CLEAN']);
    }
  });

  it('MERGEABILITY_UNKNOWN: GitHub still computing', () => {
    const w = eligibleWorld(); w.pr.state = 'unknown';
    expect(codes(listOne(w).row)).toEqual(['MERGEABILITY_UNKNOWN']);
  });

  it('NOT_OPEN: a closed or merged PR named with --pr is never ELIGIBLE', () => {
    for (const prState of ['closed', null]) {
      const w = eligibleWorld(); w.pr.prState = prState;
      expect(codes(listOne(w).row)).toEqual(['NOT_OPEN']);
    }
  });

  it('NO_BUILD_TASK: no task froze this PR, or a task froze ANOTHER PR', () => {
    const w = eligibleWorld(); w.frozen = {};
    expect(codes(listOne(w).row)).toEqual(['NO_BUILD_TASK']);
    const v = eligibleWorld(); v.frozen = { [BUILD]: [{ head: HEAD, pullRequest: `https://github.com/${REPO}/pull/1` }] };
    expect(codes(listOne(v).row)).toEqual(['NO_BUILD_TASK']);
  });

  it('BUILD_TASK_AMBIGUOUS: two root tasks froze this PR', () => {
    const w = eligibleWorld();
    const other = buildTask({ id: '01a2300000000000000000000other', handle: 'AT0.2' });
    w.tasks.push(other);
    w.frozen[other.id as string] = [{ head: HEAD, pullRequest: URL }];
    expect(codes(listOne(w).row)).toEqual(['BUILD_TASK_AMBIGUOUS']);
  });

  it('HEAD_NOT_FROZEN (not frozen): the PR head moved past the frozen head', () => {
    const w = eligibleWorld(); w.frozen[BUILD] = [{ head: OLD, pullRequest: URL }];
    expect(codes(listOne(w).row)).toContain('HEAD_NOT_FROZEN');
  });

  it('NOT_READY: a seat does not count at the head', () => {
    const w = eligibleWorld();
    w.readiness = { ready: false, head: HEAD, slots: [{ slot: 'blind', verdict: 'CHANGES_REQUESTED', counts: false }] };
    const { row } = listOne(w);
    expect(codes(row)).toEqual(['NOT_READY']);
    expect(row.reasons[0].detail).toContain('blind=CHANGES_REQUESTED');
  });

  it('NOT_READY: readiness refuses a head that is not frozen (exit 5, PR_HEAD_NOT_FROZEN), or answers no ready field', () => {
    const w = eligibleWorld();
    w.readiness = { error: { code: 5, message: "This is not the build task's frozen head.", serverCode: 'PR_HEAD_NOT_FROZEN' } };
    w.readinessCode = 5;
    const { row } = listOne(w);
    expect(row.reasons.find((r: { code: string }) => r.code === 'NOT_READY').detail).toContain('PR_HEAD_NOT_FROZEN');
    const v = eligibleWorld(); v.readiness = { head: HEAD, slots: [] };
    expect(codes(listOne(v).row)).toEqual(['NOT_READY']);
  });

  it("NO_READY_CALL: pr.ready is the BUILD ASSIGNEE's recordReadyCall; one at another head does not count", () => {
    // Confirmed live on AT0.12170.1 (hadron-server#5860, 2026-12-02): the event type is `pr.ready`, its payload is
    // {head}, and its actor is the build task's assignee, because only that assignee may call recordReadyCall
    // (src/api/graphql/schema/resolvers.prProtocol.ts). A coordinator's ready call is a different act and is NOT read here.
    const w = eligibleWorld(); w.readyHeads = [OLD];
    const { row, calls } = listOne(w);
    expect(codes(row)).toEqual(['NO_READY_CALL']);
    expect(row.reasons[0].detail).toContain("build assignee's ready call");
    expect(calls).toContainEqual(['hadron', 'team', 'events', '--task', BUILD, '--type', 'pr.ready', '--newest', '--limit', '200', '--json']);
  });

  it('NO_MERGE_TASK: none, one finished or cancelled, one under a finished completion task, one not under the build task', () => {
    for (const tasks of [
      [buildTask(), seatTask(), completionTask()],
      [buildTask(), completionTask(), mergeTask({ status: 'FINISHED' })],
      [buildTask(), completionTask(), mergeTask({ status: 'CANCELLED' })],
      [buildTask(), completionTask({ status: 'FINISHED' }), mergeTask()],
      [buildTask(), completionTask({ parentTaskId: 'someone-else' }), mergeTask()],
      // a direct child of the build task is a seat or the completion task itself, never the merge task
      [buildTask(), mergeTask({ parentTaskId: BUILD })],
    ]) {
      const w = eligibleWorld(); w.tasks = tasks;
      expect(codes(listOne(w).row)).toEqual(['NO_MERGE_TASK']);
    }
  });

  it('NO_MERGE_TASK: the completion task\'s assignee must have created it, and a seat\'s child is never one (#5908 LOCAL F1)', () => {
    // #5901: the merge task is "created by the completion manager", the assignee of the completion task it is a child of
    for (const createdBy of [{ id: 'w-bo', name: 'Bo' }, { name: 'Zora' }, null]) {
      const w = eligibleWorld(); w.tasks = [buildTask(), seatTask(), completionTask(), mergeTask({ createdBy })];
      expect(codes(listOne(w).row)).toEqual(['NO_MERGE_TASK']);
    }
    const unassigned = eligibleWorld(); unassigned.tasks = [buildTask(), completionTask({ assignee: null }), mergeTask({ createdBy: null })];
    expect(codes(listOne(unassigned).row)).toEqual(['NO_MERGE_TASK']);
    // an open seat (it carries review.slot) is not a completion task, even when its reviewer made the child
    const seat = seatTask({ status: 'STARTED', assignee: { id: 'w-dorian', name: 'Dorian' } });
    const viaSeat = eligibleWorld(); viaSeat.tasks = [buildTask(), seat, mergeTask({ parentTaskId: seat.id, createdBy: { id: 'w-dorian', name: 'Dorian' } })];
    expect(codes(listOne(viaSeat).row)).toEqual(['NO_MERGE_TASK']);
    // the control: the same chain with the completion manager as creator is the merge task
    expect(listOne(eligibleWorld()).row).toMatchObject({ status: 'ELIGIBLE', merge: 'AT0.1.9.1', completion: 'AT0.1.9' });
  });

  it('the merge task is found whether it carries the PR as a reference or only as its source; the title is never read', () => {
    for (const over of [{ via: 'source' }, { via: 'ref', title: 'anything at all' }]) {
      const w = eligibleWorld(); w.tasks = [buildTask(), seatTask(), completionTask(), mergeTask(over)];
      const { row, calls } = listOne(w);
      expect(row.reasons).toEqual([]);
      expect(row.merge).toBe('AT0.1.9.1');
      expect(calls).toContainEqual(['hadron', 'team', 'task', 'list', '--source', URL, '--limit', '200', '--json']);
    }
    // a merge task that does not carry the PR at all is not this PR's merge task
    const w = eligibleWorld(); w.tasks = [buildTask(), seatTask(), completionTask(), mergeTask({ via: 'none' })];
    expect(codes(listOne(w).row)).toEqual(['NO_MERGE_TASK']);
  });

  it('MERGE_TASK_AMBIGUOUS: two open merge tasks assigned to the operator', () => {
    const w = eligibleWorld(); w.tasks.push(mergeTask({ id: 'm2', handle: 'AT0.1.9.2' }));
    expect(codes(listOne(w).row)).toEqual(['MERGE_TASK_AMBIGUOUS']);
  });

  it('MERGE_TASK_NOT_OPERATOR: the merge task must be the operator\'s; no --operator is HELD, never skipped', () => {
    expect(codes(listOne(eligibleWorld(), 'xan').row)).toEqual([]);
    const bo = listOne(eligibleWorld(), 'Bo').row;
    expect(codes(bo)).toEqual(['MERGE_TASK_NOT_OPERATOR']);
    expect(bo.reasons[0].detail).toContain('Xan');
    const none = listOne(eligibleWorld(), null).row;
    expect(codes(none)).toEqual(['MERGE_TASK_NOT_OPERATOR']);
    expect(none.reasons[0].detail).toContain('--operator');
    const w = eligibleWorld(); w.tasks = [buildTask(), completionTask(), mergeTask({ assignee: null })];
    expect(codes(listOne(w).row)).toEqual(['MERGE_TASK_NOT_OPERATOR']);
  });

  it('MERGE_TASK_UNREADABLE: a priority that is not P1-P4, or properties that are not an object (null is not among them, #5954)', () => {
    for (const properties of [{ priority: 'P5' }, { priority: 'high' }, { priority: 1 }, { priority: 'p1 ' }, { priority: '' }, 'P1', []]) {
      const w = eligibleWorld(); w.tasks = [buildTask(), completionTask(), mergeTask({ properties })];
      const { row } = listOne(w);
      expect(codes(row)).toEqual(['MERGE_TASK_UNREADABLE']);
      expect(row.priority).toBeNull();
    }
  });

  it('a merge task with no priority is P4 (properties null as the server serves it, or absent: #5954); P1-P4 are read as written', () => {
    for (const [properties, want] of [[{}, 'P4'], [null, 'P4'], [undefined, 'P4'], [{ priority: null }, 'P4'], [{ priority: 'P1' }, 'P1'], [{ priority: 'P2' }, 'P2'], [{ priority: 'P4' }, 'P4']] as const) {
      const w = eligibleWorld(); w.tasks = [buildTask(), completionTask(), mergeTask({ properties })];
      const { row } = listOne(w);
      expect(row.reasons).toEqual([]);
      expect(row.priority).toBe(want);
    }
  });

  it('DATA_UNAVAILABLE: a failed command holds the PR, never passes it', () => {
    for (const fail of ['/comments', '/files', '--ref', '--source', '--parent', 'pr.ready', 'pr.frozen']) {
      const w = eligibleWorld(); w.fail.add(fail);
      expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
    }
    const w = eligibleWorld(); w.hasMore = true;
    expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
    const v = eligibleWorld(); v.childrenHasMore = true;
    expect(codes(listOne(v).row)).toContain('DATA_UNAVAILABLE');
  });

  it('DATA_UNAVAILABLE: a command that exits non-zero is refused even with JSON on stdout', () => {
    const w = eligibleWorld(); w.taskListCode = 1;
    expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
    // readiness may exit 5 (a refusal it answers in JSON), never 1, even when what it printed says ready
    const v = eligibleWorld(); v.readinessCode = 1;
    expect(codes(listOne(v).row)).toEqual(['DATA_UNAVAILABLE', 'NOT_READY']);
  });

  it('DATA_UNAVAILABLE: the files list at GitHub\'s 3000-file cap may be cut short', () => {
    const w = eligibleWorld(); w.files = Array.from({ length: 3000 }, (_, i) => ({ f: `src/f${i}.ts` }));
    expect(codes(listOne(w).row)).toEqual(['DATA_UNAVAILABLE']);
  });
});

/**
 * #5954 item 2: `hadron` exit 7 is the transport/unavailable class (one gateway 503 during a run held every PR). A read
 * that exits 7 is tried at most twice more, after a short fixed wait; every other code, and a third 7, stays
 * DATA_UNAVAILABLE with the exit code in the detail. `wait` is injected so the tests do not sleep.
 */
describe('#5954 merge-train list: a read that exits 7 is retried, at most twice', () => {
  /** `w`'s runner, except that the first `codes.length` calls whose line contains `match` exit with those codes. */
  function flaky(w: World, match: string, codes: number[]) {
    const inner = runnerFor(w);
    const seen: string[] = [];
    const run = (cmd: string, args: string[]) => {
      const line = `${cmd} ${args.join(' ')}`;
      if (line.includes(match)) {
        seen.push(line);
        if (seen.length <= codes.length) {
          inner.calls.push([cmd, ...args]);
          return { code: codes[seen.length - 1], stdout: '', stderr: 'Error: unavailable (HTTP 503)' };
        }
      }
      return inner.run(cmd, args);
    };
    return { run, seen };
  }
  const listWith = (run: (c: string, a: string[]) => unknown) => {
    const waits: number[] = [];
    const rows = train.list(run, { repo: REPO, prs: [N], operator: 'Xan', now: NOW, wait: (ms: number) => { waits.push(ms); } });
    return { row: rows[0], waits };
  };

  it('a task list that exits 7 once, then answers, is ELIGIBLE after one wait', () => {
    const { run, seen } = flaky(eligibleWorld(), '--ref', [7]);
    const { row, waits } = listWith(run);
    expect(row.reasons).toEqual([]);
    expect(row.status).toBe('ELIGIBLE');
    expect(seen).toHaveLength(2);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
  });

  it('exit 7 twice, then an answer, is still read (three tries in all); a gh read is retried the same way', () => {
    const t = flaky(eligibleWorld(), '--ref', [7, 7]);
    expect(listWith(t.run).row.status).toBe('ELIGIBLE');
    expect(t.seen).toHaveLength(3);
    const g = flaky(eligibleWorld(), '/comments', [7]);
    expect(listWith(g.run).row.status).toBe('ELIGIBLE');
    expect(g.seen).toHaveLength(2);
    // readiness answers exit 5 in JSON; an exit 7 before it is retried too
    const r = flaky(eligibleWorld(), 'readiness', [7]);
    expect(listWith(r.run).row.status).toBe('ELIGIBLE');
  });

  it('exit 7 on every try is DATA_UNAVAILABLE naming exit 7, after exactly three tries and two waits', () => {
    const { run, seen } = flaky(eligibleWorld(), '--ref', [7, 7, 7, 7, 7]);
    const { row, waits } = listWith(run);
    expect(codes(row)).toContain('DATA_UNAVAILABLE');
    expect(row.reasons.find((r: { code: string }) => r.code === 'DATA_UNAVAILABLE').detail).toMatch(/exited 7 \(transport error after 3 tries; run again\)/);
    expect(seen).toHaveLength(3);
    expect(waits).toHaveLength(2);
  });

  it('any other non-zero exit is final: tried once, no wait', () => {
    for (const code of [1, 2, 4, 6, 8]) {
      const { run, seen } = flaky(eligibleWorld(), '--ref', [code]);
      const { row, waits } = listWith(run);
      expect(codes(row), `exit ${code}`).toContain('DATA_UNAVAILABLE');
      expect(seen, `exit ${code}`).toHaveLength(1);
      expect(waits, `exit ${code}`).toEqual([]);
      expect(row.reasons.find((r: { code: string }) => r.code === 'DATA_UNAVAILABLE').detail, `exit ${code}`).not.toMatch(/transport/);
    }
  });
});

describe('#5903 a migration PR\'s preflight receipt is bound to its migrations, not the head (runbook §6, Xenophon\'s ruling)', () => {
  const migrationWorld = (...comments: Comment[]) => {
    const w = eligibleWorld();
    w.files.push({ f: MIGRATION, s: 'added' });
    w.comments.push(...comments);
    return w;
  };
  const hugo = (over: Partial<Comment> & { body?: string } = {}): Comment => ({ id: RECEIPT_ID, assoc: 'MEMBER', body: receipt(RECEIPT_SHA), createdAt: '2026-12-01T20:00:00Z', ...over });

  it('PREFLIGHT_NO_RECEIPT (missing receipt): a migration PR with no receipt', () => {
    const { row } = listOne(migrationWorld());
    expect(codes(row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    expect(row.migration).toBe(true);
  });

  it('same hashes at a later head stays ELIGIBLE, and the receipt link is listed', () => {
    // the receipt names an earlier head (RECEIPT_SHA); the PR head is HEAD; the migration.sql bytes are unchanged
    const { row } = listOne(migrationWorld(hugo()));
    expect(row.reasons).toEqual([]);
    expect(row.receipt).toBe(RECEIPT_URL);
    // the SHA and the path in backticks, as Hugo wrote them on #5879
    expect(codes(listOne(migrationWorld(hugo({ body: receipt(`\`${RECEIPT_SHA}\``, { hashes: `\`${DIR}\` sha256 \`${SQL_HASH}\`` }) }))).row)).toEqual([]);
  });

  it('the sha256 is of the migration.sql bytes at the PR head, read through the contents API', () => {
    const w = migrationWorld(hugo());
    const { calls } = listOne(w);
    expect(calls).toContainEqual(['gh', 'api', `repos/${REPO}/contents/${MIGRATION}?ref=${HEAD}`, '--jq', '{encoding, content}']);
  });

  it('PREFLIGHT_HASH_CHANGED: a changed migration, a migration the receipt does not list, or a listed one the PR dropped', () => {
    const changed = migrationWorld(hugo()); changed.sql[DIR] = `${SQL}-- edited\n`;
    expect(codes(listOne(changed).row)).toEqual(['PREFLIGHT_HASH_CHANGED']);
    const added = migrationWorld(hugo()); added.files.push({ f: 'prisma/migrations/20261202010000_y/migration.sql', s: 'added' }); added.sql['20261202010000_y'] = 'SELECT 1;\n';
    expect(codes(listOne(added).row)).toEqual(['PREFLIGHT_HASH_CHANGED']);
    const dropped = migrationWorld(hugo({ body: receipt(RECEIPT_SHA, { hashes: `${DIR} sha256 ${SQL_HASH}\n20261202010000_y sha256 ${'b'.repeat(64)}` }) }));
    expect(codes(listOne(dropped).row)).toEqual(['PREFLIGHT_HASH_CHANGED']);
  });

  it('PREFLIGHT_RECEIPT_STALE: a receipt over 72 h old', () => {
    expect(codes(listOne(migrationWorld(hugo({ createdAt: '2026-11-29T09:59:00Z' }))).row)).toEqual(['PREFLIGHT_RECEIPT_STALE']);
    expect(codes(listOne(migrationWorld(hugo({ createdAt: '2026-11-29T10:01:00Z' }))).row)).toEqual([]);
  });

  it('PREFLIGHT_MAIN_MIGRATION: main gained a migration since the receipt\'s SHA', () => {
    const w = migrationWorld(hugo()); w.trees.main = ['20261101000000_old', '20261202050000_other'];
    const { row, calls } = listOne(w);
    expect(codes(row)).toEqual(['PREFLIGHT_MAIN_MIGRATION']);
    expect(row.reasons[0].detail).toContain('20261202050000_other');
    // "since the receipt" is main at the SHA the receipt records, checked to be on main, never the PR's own tree
    expect(calls).toContainEqual(['gh', 'api', `repos/${REPO}/compare/main...${MAIN_SHA}`, '--jq', '{status, base: .merge_base_commit.sha, date: .merge_base_commit.commit.committer.date}']);
    expect(calls).toContainEqual(['gh', 'api', `repos/${REPO}/git/trees/${MAIN_SHA}:prisma/migrations`, '--jq', '{truncated, dirs: [.tree[] | select(.type == "tree") | .path]}']);
  });

  it('PREFLIGHT_MAIN_MIGRATION: main gained the SAME directory the PR adds, after the receipt (#5908 LOCAL F2)', () => {
    const w = migrationWorld(hugo()); w.trees.main = ['20261101000000_old', DIR];
    const { row } = listOne(w);
    expect(codes(row)).toEqual(['PREFLIGHT_MAIN_MIGRATION']);
    expect(row.reasons[0].detail).toContain(DIR);
    // the control: main unchanged since the receipt, and a PR that changes a migration main already had then
    expect(codes(listOne(migrationWorld(hugo())).row)).toEqual([]);
    const changes = migrationWorld(hugo()); changes.files[1].s = 'modified'; changes.trees.main = ['20261101000000_old', DIR]; changes.trees[MAIN_SHA] = ['20261101000000_old', DIR];
    expect(codes(listOne(changes).row)).toEqual([]);
  });

  it('main at the receipt is the SHA the receipt records, not a merge base (#5908 BLIND F1 at bb279cd6, LOCAL F2 shared commit)', () => {
    // BLIND F1: a migration main gained after the PR branched but BEFORE the preflight is not newer
    const before = migrationWorld(hugo()); before.trees.main = ['20261101000000_old', '20261201000000_between']; before.trees[MAIN_SHA] = ['20261101000000_old', '20261201000000_between'];
    expect(codes(listOne(before).row)).toEqual([]);
    // LOCAL F2: one that reached main AFTER the preflight through a commit the PR shares is newer, whatever the merge base holds
    const shared = migrationWorld(hugo()); shared.trees.main = ['20261101000000_old', '20261202030000_shared'];
    expect(codes(listOne(shared).row)).toEqual(['PREFLIGHT_MAIN_MIGRATION']);
  });

  it('PREFLIGHT_MAIN_SHA_INVALID: a receipt with no Main line, an abbreviated one, or one not on main', () => {
    expect(codes(listOne(migrationWorld(hugo({ body: receipt(RECEIPT_SHA, { main: null }) }))).row)).toEqual(['PREFLIGHT_MAIN_SHA_INVALID']);
    expect(codes(listOne(migrationWorld(hugo({ body: receipt(RECEIPT_SHA, { main: MAIN_SHA.slice(0, 8) }) }))).row)).toEqual(['PREFLIGHT_MAIN_SHA_INVALID']);
    for (const status of ['ahead', 'diverged']) {
      const w = migrationWorld(hugo()); w.onMain[MAIN_SHA] = status;
      const { row, calls } = listOne(w);
      expect(codes(row)).toEqual(['PREFLIGHT_MAIN_SHA_INVALID']);
      expect(calls.some((x) => String(x[2]).includes(`/git/trees/${MAIN_SHA}`))).toBe(false);
    }
    // the SHA in backticks, as receipts write SHAs
    expect(codes(listOne(migrationWorld(hugo({ body: receipt(RECEIPT_SHA, { main: `\`${MAIN_SHA}\`` }) }))).row)).toEqual([]);
  });

  it('the Main: hex is read in either case; an absent line and a malformed one are told apart (#6038 BLIND P3)', () => {
    const HEXY = 'abcdef0123456789abcdef0123456789abcdef01';
    const upper = migrationWorld(hugo({ body: receipt(RECEIPT_SHA, { main: HEXY.toUpperCase() }) }));
    upper.onMain[HEXY] = 'behind'; upper.trees[HEXY] = ['20261101000000_old'];
    expect(codes(listOne(upper).row)).toEqual([]);
    const absent = listOne(migrationWorld(hugo({ body: receipt(RECEIPT_SHA, { main: null }) }))).row;
    const short8 = listOne(migrationWorld(hugo({ body: receipt(RECEIPT_SHA, { main: MAIN_SHA.slice(0, 8) }) }))).row;
    expect(absent.reasons[0].detail).toContain('no Main: line');
    expect(short8.reasons[0].detail).toContain('not a full 40-hex SHA');
  });

  it('PREFLIGHT_MAIN_SHA_INVALID: a Main: SHA committed after the receipt was posted was not main when it ran (#6038 BLIND P2)', () => {
    const later = migrationWorld(hugo()); later.mainDates = { [MAIN_SHA]: '2026-12-01T20:00:01Z' };
    const { row } = listOne(later);
    expect(codes(row)).toEqual(['PREFLIGHT_MAIN_SHA_INVALID']);
    expect(row.reasons[0].detail).toContain('committed after the receipt');
    const same = migrationWorld(hugo()); same.mainDates = { [MAIN_SHA]: '2026-12-01T20:00:00Z' };
    expect(codes(listOne(same).row)).toEqual([]);
  });

  it('DATA_UNAVAILABLE: a compare with no commit date, a merge base that is not the Main: SHA, or an unknown status', () => {
    const undated = migrationWorld(hugo()); undated.mainDates = { [MAIN_SHA]: null };
    expect(codes(listOne(undated).row)).toEqual(['DATA_UNAVAILABLE']);
    const elsewhere = migrationWorld(hugo()); elsewhere.compareBase = { [MAIN_SHA]: RECEIPT_SHA };
    const e = listOne(elsewhere);
    expect(codes(e.row)).toEqual(['DATA_UNAVAILABLE']);
    expect(e.calls.some((x) => String(x[2]).includes(`/git/trees/${MAIN_SHA}`))).toBe(false);
    const unknown = migrationWorld(hugo()); unknown.onMain[MAIN_SHA] = 'unknown';
    const u = listOne(unknown);
    expect(codes(u.row)).toEqual(['DATA_UNAVAILABLE']);
    expect(u.calls.some((x) => String(x[2]).includes(`/git/trees/${MAIN_SHA}`))).toBe(false);
  });

  it('two receipts that record one Main: SHA look it up once', () => {
    const { row, calls } = listOne(migrationWorld(hugo(), hugo({ id: RECEIPT_ID + 1 })));
    expect(codes(row)).toEqual([]);
    expect(calls.filter((x) => String(x[2]).includes(`/compare/main...${MAIN_SHA}`))).toHaveLength(1);
    expect(calls.filter((x) => String(x[2]).includes(`/git/trees/${MAIN_SHA}`))).toHaveLength(1);
  });

  it('only this PR\'s member receipts are looked up, and one that cannot be looked up holds only itself', () => {
    const OTHER = 'ffffeeeeddddccccbbbbaaaa9999888877776666';
    for (const c of [hugo({ id: RECEIPT_ID + 1, body: receipt(OTHER, { pr: 'hadron-server#1', main: OTHER }) }), hugo({ id: RECEIPT_ID + 1, body: receipt(OTHER, { main: OTHER }), assoc: 'NONE' })]) {
      const { row, calls } = listOne(migrationWorld(hugo(), c));
      expect(codes(row)).toEqual([]);
      expect(calls.some((x) => x.join(' ').includes(OTHER))).toBe(false);
    }
    // a newer receipt for this PR whose main cannot be read: the older valid one still counts
    const w = migrationWorld(hugo(), hugo({ id: RECEIPT_ID + 5, body: receipt(OTHER, { main: OTHER }) })); w.fail.add(OTHER);
    expect(listOne(w).row).toMatchObject({ status: 'ELIGIBLE', receipt: RECEIPT_URL });
  });

  it('PREFLIGHT_NO_RECEIPT (receipt for another PR): another PR, another repo, a FAIL, a non-member\'s, a quote, an abbreviated SHA', () => {
    for (const c of [
      hugo({ body: receipt(RECEIPT_SHA, { pr: 'hadron-server#1' }) }),
      hugo({ body: receipt(RECEIPT_SHA, { pr: `hadron-cli#${N}` }) }),
      hugo({ body: receipt(RECEIPT_SHA, { verdict: 'FAIL' }) }),
      hugo({ assoc: 'NONE' }),
      hugo({ body: `Quoting it:\n> PROD PREFLIGHT RECEIPT — PASS\n> PR: hadron-server#${N} at ${RECEIPT_SHA}\n> ${DIR} sha256 ${SQL_HASH}` }),
      hugo({ body: receipt(RECEIPT_SHA.slice(0, 8)) }),
      hugo({ body: `Preflight request at ${HEAD}\nPR: hadron-server#${N} at ${HEAD}` }),
      // the header is exactly PASS (security P3-1)
      hugo({ body: receipt(RECEIPT_SHA, { verdict: 'PASS / FAIL' }) }),
      hugo({ body: receipt(RECEIPT_SHA, { verdict: 'PASS-WITH-WARNINGS' }) }),
    ]) {
      expect(codes(listOne(migrationWorld(c)).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    }
  });

  it('an older valid receipt still counts when a newer one fails; the newest one\'s reasons are given when none holds', () => {
    const w = migrationWorld(hugo(), hugo({ id: RECEIPT_ID + 5, body: receipt(RECEIPT_SHA, { hashes: `${DIR} sha256 ${'c'.repeat(64)}` }) }));
    expect(listOne(w).row.receipt).toBe(RECEIPT_URL);
  });

  it('MIGRATION_UNVERIFIABLE: a migration renamed OUT of prisma/migrations/, removed, or another file there', () => {
    for (const f of [{ f: 'prisma/x.sql', p: MIGRATION, s: 'renamed' }, { f: MIGRATION, s: 'removed' }, { f: 'prisma/migrations/migration_lock.toml', s: 'modified' }]) {
      const w = eligibleWorld(); w.files.push(f);
      const { row, calls } = listOne(w);
      expect(codes(row)).toEqual(['MIGRATION_UNVERIFIABLE']);
      expect(row.migration).toBe(true);
      expect(calls.find((c) => String(c[2]).includes('/files'))?.join(' ')).toContain('previous_filename');
    }
  });

  it('an unreadable migration hash keeps the observed migration fact on the row (#5908 LOCAL F2)', () => {
    const w = migrationWorld(hugo()); w.fail.add('/contents/');
    const { row } = listOne(w);
    expect(codes(row)).toContain('DATA_UNAVAILABLE');
    expect(row.migration).toBe(true);
    const big = migrationWorld(hugo()); big.bigFile = true;
    expect(listOne(big).row.migration).toBe(true);
  });

  it('DATA_UNAVAILABLE: an unreadable hash or tree holds, never passes', () => {
    for (const fail of ['/contents/', ':prisma/migrations', '/compare/']) {
      const w = migrationWorld(hugo()); w.fail.add(fail);
      expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
    }
    // a file over the contents API's 1 MB limit comes back with no base64 content; a tree listing may be cut short
    const big = migrationWorld(hugo()); big.bigFile = true;
    expect(codes(listOne(big).row)).toContain('DATA_UNAVAILABLE');
    const cut = migrationWorld(hugo()); cut.treeTruncated = true;
    expect(codes(listOne(cut).row)).toContain('DATA_UNAVAILABLE');
    // a compare that answers no status is unreadable, never on main
    const odd = migrationWorld(hugo()); odd.onMain[MAIN_SHA] = '';
    expect(codes(listOne(odd).row)).toEqual(['DATA_UNAVAILABLE']);
  });

  it('judgePreflight on its own (as the #5906 push guard calls it) holds a receipt whose SHA\'s migrations were not read', () => {
    const base = {
      repo: REPO, number: N, now: NOW, unverifiable: [], mainMigrations: new Set(['20261101000000_old']),
      notOnMain: new Map(), mainDates: new Map([[MAIN_SHA, '2026-12-01T19:00:00Z']]),
      migrations: new Map([[DIR, SQL_HASH]]),
      comments: [{ id: RECEIPT_ID, url: RECEIPT_URL, assoc: 'MEMBER', createdAt: '2026-12-01T20:00:00Z', body: receipt(RECEIPT_SHA) }],
    };
    expect(train.judgePreflight({ ...base, trees: new Map([[MAIN_SHA, new Set(['20261101000000_old'])]]) })).toMatchObject({ receipt: RECEIPT_URL, reasons: [] });
    expect(train.judgePreflight({ ...base, trees: new Map() }).reasons.map((r: { code: string }) => r.code)).toEqual(['DATA_UNAVAILABLE']);
    // a Main: SHA the caller found off main is HELD, even with its tree read
    const off = train.judgePreflight({ ...base, trees: new Map([[MAIN_SHA, new Set(['20261101000000_old'])]]), notOnMain: new Map([[MAIN_SHA, 'diverged']]) });
    expect(off.reasons.map((r: { code: string }) => r.code)).toEqual(['PREFLIGHT_MAIN_SHA_INVALID']);
    // a caller that leaves out a fact map is refused loudly, never read as on main (#6038 BLIND P2)
    for (const k of ['trees', 'notOnMain', 'mainDates']) {
      expect(() => train.judgePreflight({ ...base, trees: new Map(), [k]: undefined })).toThrow(new TypeError(`judgePreflight: ${k} must be a Map`));
    }
    // a receipt with no readable time is stale, never fresh (security P3-2: now - NaN passes a 72 h check)
    const timeless = { ...base, trees: new Map([[MAIN_SHA, new Set(['20261101000000_old'])]]), comments: [{ ...base.comments[0], createdAt: 'not a time' }] };
    expect(train.judgePreflight(timeless).reasons.map((r: { code: string }) => r.code)).toEqual(['PREFLIGHT_RECEIPT_STALE']);
  });

  it('a PR with no migration needs no receipt and reads no hash or tree', () => {
    const { row, calls } = listOne(eligibleWorld());
    expect(codes(row)).toEqual([]);
    expect(calls.some((c) => String(c[2]).includes('/contents/') || String(c[2]).includes('/git/trees/'))).toBe(false);
  });
});

describe('#5903 the train plan: priority, arrival, at most 6', () => {
  const row = (number: number, priority: string, mergeCreatedAt: string, status = 'ELIGIBLE') => ({ number, priority, mergeCreatedAt, status });

  it('P1 is merged alone', () => {
    const plan = train.planTrain([row(1, 'P4', '2026-12-02T01:00:00Z'), row(2, 'P1', '2026-12-02T03:00:00Z'), row(3, 'P1', '2026-12-02T04:00:00Z'), row(4, 'P2', '2026-12-02T02:00:00Z')]);
    expect(plan.prs).toEqual([2]);
    expect(plan.rule).toContain('P1');
  });

  it('otherwise P2, then P3, then P4 by arrival of the merge task, up to the cap of 6', () => {
    const rows = [
      row(10, 'P4', '2026-12-02T01:00:00Z'), row(11, 'P4', '2026-12-02T00:30:00Z'), row(12, 'P3', '2026-12-02T05:00:00Z'),
      row(13, 'P2', '2026-12-02T06:00:00Z'), row(14, 'P4', '2026-12-02T02:00:00Z'), row(15, 'P4', '2026-12-02T03:00:00Z'),
      row(16, 'P4', '2026-12-02T04:00:00Z'), row(17, 'P3', '2026-12-02T04:30:00Z'), row(18, 'P1', '2026-12-02T00:00:00Z', 'HELD'),
    ];
    expect(train.planTrain(rows).prs).toEqual([13, 17, 12, 11, 10, 14]);
    expect(train.TRAIN_CAP).toBe(6);
    expect(train.planTrain(rows, { cap: 2 }).prs).toEqual([13, 17]);
  });

  it('a train does not wait to fill, and HELD PRs never board', () => {
    expect(train.planTrain([row(1, 'P4', '2026-12-02T01:00:00Z')]).prs).toEqual([1]);
    expect(train.planTrain([row(1, 'P4', '2026-12-02T01:00:00Z', 'HELD')]).prs).toEqual([]);
  });
});

describe('#5903 the blocked window (fixed :15-:27 until #5911 supplies the App\'s merge schedule)', () => {
  it('minutes 15 through 27 past the hour are blocked, the rest are not', () => {
    const at = (m: number, s = 0) => new Date(Date.UTC(2026, 11, 2, 10, m, s));
    expect(train.BLOCKED_WINDOW).toEqual({ fromMinute: 15, toMinute: 27 });
    for (const m of [15, 20, 27]) expect(train.inBlockedWindow(at(m))).toBe(true);
    expect(train.inBlockedWindow(at(27, 59))).toBe(true);
    for (const m of [0, 14, 28, 59]) expect(train.inBlockedWindow(at(m))).toBe(false);
    expect(train.inBlockedWindow(at(14, 59))).toBe(false);
  });
});

describe('#5903 the command line', () => {
  it('dispatches list, prints JSON rows and the train, and refuses unknown commands and arguments', () => {
    const { run } = runnerFor(eligibleWorld());
    const out: string[] = [];
    const err: string[] = [];
    expect(train.main(['list', '--pr', String(N), '--operator', 'Xan', '--json'], { run, out: (s: string) => out.push(s), err: (s: string) => err.push(s) })).toBe(0);
    const json = JSON.parse(out[0]);
    expect(json.rows[0]).toMatchObject({ number: N, status: 'ELIGIBLE', head: HEAD, merge: 'AT0.1.9.1', priority: 'P3' });
    expect(json.train).toMatchObject({ prs: [N], cap: 6 });
    expect(train.main(['push'], { run, out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(train.main(['list', '--pr', 'x'], { run, out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(train.main(['list', '--bogus'], { run, out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
  });

  it('carries no merge-base residual: --help and the rows ask for no manual main-migration check (#5914; #5908 BLIND F1, LOCAL F1)', () => {
    const out: string[] = [];
    expect(train.main(['--help'], { run: () => { throw new Error('no command runs'); }, out: (s: string) => out.push(s), err: () => {} })).toBe(0);
    expect(out.join('\n')).toContain(train.USAGE);
    expect(out.join('\n')).not.toMatch(/#5914|merge base|by hand/i);
    // the operator still judges whether a newer migration touches the same tables (#6038 BLIND P3)
    expect(out.join('\n')).toContain("same tables is the operator's call");
    expect(train.MAIN_MIGRATION_MANUAL).toBeUndefined();
    const w = eligibleWorld(); w.files.push({ f: MIGRATION, s: 'added' }); w.comments.push({ id: RECEIPT_ID, assoc: 'MEMBER', body: receipt(RECEIPT_SHA), createdAt: '2026-12-01T20:00:00Z' });
    const text: string[] = [];
    expect(train.main(['list', '--pr', String(N), '--operator', 'Xan'], { run: runnerFor(w).run, out: (s: string) => text.push(s), err: () => {} })).toBe(0);
    expect(text.join('\n')).not.toMatch(/main-migration check|by hand/);
    const json: string[] = [];
    train.main(['list', '--pr', String(N), '--operator', 'Xan', '--json'], { run: runnerFor(w).run, out: (s: string) => json.push(s), err: () => {} });
    expect(JSON.parse(json[0]).rows[0]).not.toHaveProperty('manualCheck');
  });

  it('runs only gh and hadron, never git or a shell', () => {
    const { calls } = listOne(eligibleWorld());
    expect(new Set(calls.map((c) => c[0]))).toEqual(new Set(['gh', 'hadron']));
  });
});
