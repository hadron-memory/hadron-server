/**
 * hadron-server#5903 (slice 1 of #5901): `merge-train list` and the merge-time marker parser.
 *
 * Every test drives the script through its injectable runner with fake `gh` and `hadron` output shaped like the live
 * output it was confirmed against on 2026-12-02 (hadron-server#5860 and its build task AT0.12170.1). Each HELD reason
 * has a named test below; removing its check turns that test red (the mutant list is in the PR).
 */
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'hadron-memory/hadron-server';
const N = 5999;
const URL = `https://github.com/${REPO}/pull/${N}`;
const HEAD = '7e25dab02fbdcac6f207b2cc62ea6ea45ea46581';
const OLD = 'd8ff6eac3750f4e0a242cab96c5df12f07e0c2d5';
const BUILD = '01a2327678377e05a0018dbf12c03953';
const COMPLETION = '01a234aadc3277d0bc35bdd5042afa49';
const RECEIPT_ID = 7400000001;
const RECEIPT_URL = `${URL}#issuecomment-${RECEIPT_ID}`;

type Comment = { id: number; assoc: string; body: string };
type Task = Record<string, unknown>;

/** The live world one PR sees: everything the fake runner answers from. */
interface World {
  pr: { draft: boolean; head: string; ref: string; state: string | null; prState?: string | null };
  /** The files endpoint's entries: the current path and, for a rename, the path it had before. */
  files: { f: string; p?: string | null }[];
  taskListCode?: number;
  childrenHasMore?: boolean;
  comments: Comment[];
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
  return { id: BUILD, handle: 'AT0.1', parentTaskId: '01a2327670000000000000000000parent', status: 'STARTED', title: 'Build hadron-server#5999', description: '', assignee: { name: 'Braxton' }, ...over };
}
function completionTask(over: Partial<Task> = {}): Task {
  return {
    id: COMPLETION, handle: 'AT0.1.9', parentTaskId: BUILD, status: 'PENDING',
    title: `Complete hadron-memory/hadron-server#${N} at ${HEAD.slice(0, 8)}`,
    description: `Frozen head: ${HEAD}\nKnown limits: none.`, assignee: { name: 'Xan' },
    // live shape (AT0.11999.14, hadron-server#5773): the PR is the task's source, with no pull-request reference, so the
    // `--ref` list never returns it; only the build task's children do (local F1 on #5908)
    source: URL, refless: true, ...over,
  };
}
function seatTask(over: Partial<Task> = {}): Task {
  return { id: '01a2300000000000000000000000seat', handle: 'AT0.1.1', parentTaskId: BUILD, status: 'FINISHED', title: `#${N} LOCAL at ${HEAD.slice(0, 8)}`, description: '', assignee: { name: 'Dorian' }, ...over };
}

function eligibleWorld(): World {
  return {
    pr: { draft: false, head: HEAD, ref: 'braxton/5999-x', state: 'clean', prState: 'open' },
    files: [{ f: 'src/lib/x.ts', p: null }],
    comments: [{ id: 1, assoc: 'MEMBER', body: `**Fix head (frozen): \`${HEAD}\`**` }],
    tasks: [buildTask(), seatTask(), completionTask()],
    hasMore: false,
    frozen: { [BUILD]: [{ head: HEAD, pullRequest: URL }] },
    readiness: { ready: true, head: HEAD, slots: [{ slot: 'local', currentTaskId: '01a2300000000000000000000000seat', state: 'FINISHED', verdict: 'APPROVE', head: HEAD, counts: true }] },
    readinessCode: 0,
    readyHeads: [HEAD],
    fail: new Set(),
  };
}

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
      if (path === `repos/${REPO}/issues/${N}/comments?per_page=100`) return lines(w.comments);
    }
    if (cmd === 'hadron' && args[1] === 'task' && args[2] === 'list' && args.includes('--parent')) {
      const parent = args[args.indexOf('--parent') + 1];
      const kids = w.tasks.filter((t) => t.parentTaskId === parent).map(({ refless: _r, ...t }) => t);
      return ok(JSON.stringify({ tasks: kids, total: kids.length, hasMore: w.childrenHasMore ?? false }));
    }
    if (cmd === 'hadron' && args[1] === 'task' && args[2] === 'list') {
      const tasks = w.tasks.filter((t) => !t.refless);
      return ok(JSON.stringify({ tasks, total: tasks.length, hasMore: w.hasMore }), w.taskListCode ?? 0);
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
  const rows = train.list(run, { repo: REPO, prs: [N], operator });
  return { row: rows[0], calls };
}
const codes = (row: { reasons: { code: string }[] }) => row.reasons.map((r) => r.code);

describe('#5903 merge-train list: ELIGIBLE only when every fact is present', () => {
  it('a PR frozen, READY, ready-called and with a completion task at the head is ELIGIBLE', () => {
    const { row } = listOne(eligibleWorld());
    expect(row.reasons).toEqual([]);
    expect(row.status).toBe('ELIGIBLE');
    expect(row.build).toBe('AT0.1');
    expect(row.completion).toBe('AT0.1.9');
    // the seats at the head, from readiness (local F6)
    expect(row.seats).toEqual([{ slot: 'local', verdict: 'APPROVE', state: 'FINISHED', task: '01a2300000000000000000000000seat', head: HEAD, counts: true }]);
  });

  it('the text output prints the seats at the head (local F6)', () => {
    const { run } = runnerFor(eligibleWorld());
    const out: string[] = [];
    expect(train.main(['list', '--pr', String(N), '--operator', 'Xan'], { run, out: (x: string) => out.push(x), err: () => {} })).toBe(0);
    expect(out[0]).toContain('seats: local=APPROVE (01a2300000000000000000000000seat, counts)');
  });

  it('without --pr it lists the open non-draft PRs', () => {
    const w = eligibleWorld();
    const { run } = runnerFor(w);
    expect(train.list(run, { repo: REPO, operator: 'Xan' }).map((r: { number: number }) => r.number)).toEqual([N]);
    w.pr.draft = true;
    expect(train.list(runnerFor(w).run, { repo: REPO, operator: 'Xan' })).toEqual([]);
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

  it('NOT_CLEAN: every mergeable_state but clean, dirty and unknown (local F2)', () => {
    for (const state of ['blocked', 'unstable', 'behind', 'has_hooks', 'draft', 'whatever']) {
      const w = eligibleWorld(); w.pr.state = state;
      expect(codes(listOne(w).row)).toEqual(['NOT_CLEAN']);
    }
  });

  it('MERGEABILITY_UNKNOWN: GitHub still computing', () => {
    const w = eligibleWorld(); w.pr.state = 'unknown';
    expect(codes(listOne(w).row)).toEqual(['MERGEABILITY_UNKNOWN']);
  });

  it('NO_BUILD_TASK: no task froze this PR', () => {
    const w = eligibleWorld(); w.frozen = {};
    expect(codes(listOne(w).row)).toEqual(['NO_BUILD_TASK']);
  });

  it('NO_BUILD_TASK: a task froze ANOTHER PR', () => {
    const w = eligibleWorld(); w.frozen = { [BUILD]: [{ head: HEAD, pullRequest: `https://github.com/${REPO}/pull/1` }] };
    expect(codes(listOne(w).row)).toEqual(['NO_BUILD_TASK']);
  });

  it('BUILD_TASK_AMBIGUOUS: two root tasks froze this PR', () => {
    const w = eligibleWorld();
    const other = buildTask({ id: '01a2300000000000000000000other', handle: 'AT0.2' });
    w.tasks.push(other);
    w.frozen[other.id as string] = [{ head: HEAD, pullRequest: URL }];
    expect(codes(listOne(w).row)).toEqual(['BUILD_TASK_AMBIGUOUS']);
  });

  it('HEAD_NOT_FROZEN: the PR head moved past the frozen head', () => {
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

  it('NOT_READY: readiness refuses a head that is not frozen (exit 5, PR_HEAD_NOT_FROZEN)', () => {
    const w = eligibleWorld();
    w.readiness = { error: { code: 5, message: "This is not the build task's frozen head.", serverCode: 'PR_HEAD_NOT_FROZEN' } };
    w.readinessCode = 5;
    const { row } = listOne(w);
    expect(codes(row)).toContain('NOT_READY');
    expect(row.reasons.find((r: { code: string }) => r.code === 'NOT_READY').detail).toContain('PR_HEAD_NOT_FROZEN');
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

  it('NO_COMPLETION_TASK: none, one for another head, one finished, one not titled Complete', () => {
    for (const tasks of [
      [buildTask()],
      [buildTask(), completionTask({ title: `Complete hadron-memory/hadron-server#${N} at ${OLD.slice(0, 8)}`, description: `Frozen head: ${OLD}` })],
      [buildTask(), completionTask({ status: 'FINISHED' })],
      [buildTask(), completionTask({ title: `Merge #${N} at ${HEAD.slice(0, 8)}` })],
      [buildTask(), completionTask({ parentTaskId: 'someone-else' })],
    ]) {
      const w = eligibleWorld(); w.tasks = tasks;
      expect(codes(listOne(w).row)).toEqual(['NO_COMPLETION_TASK']);
    }
  });

  it('COMPLETION_TASK_AMBIGUOUS: two open completion tasks at the head', () => {
    const w = eligibleWorld(); w.tasks.push(completionTask({ id: 'c2', handle: 'AT0.1.10' }));
    expect(codes(listOne(w).row)).toEqual(['COMPLETION_TASK_AMBIGUOUS']);
  });

  it('a completion task that names the abbreviated head only in its description counts (blind P2-2)', () => {
    const w = eligibleWorld();
    w.tasks = [buildTask(), seatTask(), completionTask({ title: `Complete hadron-memory/hadron-server#${N}`, description: `Frozen head ${HEAD.slice(0, 8)}.` })];
    const { row } = listOne(w);
    expect(row.reasons).toEqual([]);
    expect(row.completion).toBe('AT0.1.9');
  });

  it('COMPLETION_NOT_OPERATOR: the completion task must be the operator\'s; no --operator is HELD, never skipped (local F5)', () => {
    expect(codes(listOne(eligibleWorld(), 'Xan').row)).toEqual([]);
    expect(codes(listOne(eligibleWorld(), 'xan').row)).toEqual([]);
    expect(codes(listOne(eligibleWorld(), 'Bo').row)).toEqual(['COMPLETION_NOT_OPERATOR']);
    const none = listOne(eligibleWorld(), null).row;
    expect(codes(none)).toEqual(['COMPLETION_NOT_OPERATOR']);
    expect(none.reasons[0].detail).toContain('--operator');
    const w = eligibleWorld(); w.tasks = [buildTask(), seatTask(), completionTask({ assignee: null })];
    expect(codes(listOne(w).row)).toEqual(['COMPLETION_NOT_OPERATOR']);
  });

  it('the completion task is found among the build task\'s children, as live tasks carry the PR only as source (local F1)', () => {
    const { row, calls } = listOne(eligibleWorld());
    expect(row.completion).toBe('AT0.1.9');
    expect(calls).toContainEqual(['hadron', 'team', 'task', 'list', '--parent', BUILD, '--limit', '200', '--json']);
  });

  it('DATA_UNAVAILABLE: more children of the build task than one page holds', () => {
    const w = eligibleWorld(); w.childrenHasMore = true;
    expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
  });

  it('MARKER_UNREADABLE: a marker key in any other form', () => {
    for (const line of ['merge-window: not 15-28', 'Merge-Hold:', 'prod-preflight: maybe', 'prod-preflight: receipt', '- merge-window: after 30']) {
      const w = eligibleWorld(); w.tasks = [buildTask(), completionTask({ description: `Frozen head: ${HEAD}\n${line}` })];
      expect(codes(listOne(w).row)).toEqual(['MARKER_UNREADABLE']);
    }
  });

  it('MERGE_HOLD: from the completion task, or from a member\'s PR comment', () => {
    const a = eligibleWorld(); a.tasks = [buildTask(), completionTask({ description: `Frozen head: ${HEAD}\nmerge-hold: waits for portal#2794` })];
    const ra = listOne(a).row;
    expect(codes(ra)).toEqual(['MERGE_HOLD']);
    expect(ra.reasons[0].detail).toBe('waits for portal#2794');
    const b = eligibleWorld(); b.comments.push({ id: 2, assoc: 'MEMBER', body: 'merge-hold: release order' });
    expect(codes(listOne(b).row)).toEqual(['MERGE_HOLD']);
  });

  it('merge-hold: released <who> <why> releases the holds before it; a later hold holds again (local F4)', () => {
    const hold = 'merge-hold: release order not ruled (QBG)';
    const release = 'merge-hold: released Petra 2026-12-02 QBG ruled, existing subscriptions stay';
    expect(train.parseMarkers(`${hold}\n${release}`)).toMatchObject({ holds: [], unreadable: [] });
    expect(train.parseMarkers(`${hold}\n${release}\nmerge-hold: second reason`).holds).toEqual(['second reason']);
    expect(train.parseMarkers(`${release}\n${hold}`).holds).toEqual(['release order not ruled (QBG)']);
    // across sources, in order: the completion task, then member comments oldest first
    const a = eligibleWorld(); a.tasks = [buildTask(), completionTask({ description: `Frozen head: ${HEAD}\n${hold}` })];
    a.comments.push({ id: 5, assoc: 'MEMBER', body: release });
    expect(codes(listOne(a).row)).toEqual([]);
    const b = eligibleWorld(); b.tasks = [buildTask(), completionTask({ description: `Frozen head: ${HEAD}\n${release}` })];
    b.comments.push({ id: 5, assoc: 'MEMBER', body: hold });
    expect(codes(listOne(b).row)).toEqual(['MERGE_HOLD']);
    const c = eligibleWorld(); c.comments.push({ id: 7, assoc: 'MEMBER', body: release }, { id: 6, assoc: 'MEMBER', body: hold });
    expect(codes(listOne(c).row)).toEqual([]);
    // a non-member cannot release a member's hold
    const d = eligibleWorld(); d.comments.push({ id: 6, assoc: 'MEMBER', body: hold }, { id: 7, assoc: 'NONE', body: release });
    expect(codes(listOne(d).row)).toEqual(['MERGE_HOLD']);
    // a release with no who and why is unreadable, never a hold whose reason is "released"
    expect(train.parseMarkers('merge-hold: released')).toMatchObject({ holds: [], unreadable: ['merge-hold: released'] });
    expect(train.parseMarkers('merge-hold: released Petra')).toMatchObject({ holds: [], unreadable: ['merge-hold: released Petra'] });
  });

  it('PREFLIGHT_NO_RECEIPT: prod-preflight required with no receipt', () => {
    const w = eligibleWorld(); w.tasks = [buildTask(), completionTask({ description: `Frozen head: ${HEAD}\nprod-preflight: required` })];
    expect(codes(listOne(w).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
  });

  it('PREFLIGHT_NO_RECEIPT: a migration PR needs a receipt even unmarked', () => {
    const w = eligibleWorld(); w.files.push({ f: 'prisma/migrations/20261202000000_x/migration.sql' });
    expect(codes(listOne(w).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
  });

  it('PREFLIGHT_NO_RECEIPT: a migration renamed OUT of prisma/migrations/ still needs a receipt (blind P2-3)', () => {
    const w = eligibleWorld(); w.files.push({ f: 'prisma/x.sql', p: 'prisma/migrations/20261202000000_x/migration.sql' });
    const { row, calls } = listOne(w);
    expect(codes(row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    // the files query must ask GitHub for the previous path, or the fake world above proves nothing
    const files = calls.find((c) => String(c[2]).includes('/files'));
    expect(files?.join(' ')).toContain('previous_filename');
  });

  it('NOT_OPEN: a closed or merged PR named with --pr is never ELIGIBLE (blind P2-1)', () => {
    for (const prState of ['closed', null]) {
      const w = eligibleWorld(); w.pr.prState = prState;
      expect(codes(listOne(w).row)).toEqual(['NOT_OPEN']);
    }
  });

  it('DATA_UNAVAILABLE: the files list at GitHub\'s 3000-file cap may be cut short (security P3-3)', () => {
    const w = eligibleWorld(); w.files = Array.from({ length: 3000 }, (_, i) => ({ f: `src/f${i}.ts` }));
    expect(codes(listOne(w).row)).toEqual(['DATA_UNAVAILABLE']);
  });

  it('DATA_UNAVAILABLE: a command that exits non-zero is refused even with JSON on stdout (security P3-3, R11)', () => {
    const w = eligibleWorld(); w.taskListCode = 1;
    expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
  });

  it('NOT_READY: a readiness answer with no ready field (security P3-3, R15)', () => {
    const w = eligibleWorld(); w.readiness = { head: HEAD, slots: [] };
    expect(codes(listOne(w).row)).toEqual(['NOT_READY']);
  });

  it('DATA_UNAVAILABLE: a failed command holds the PR, never passes it', () => {
    for (const fail of ['/comments', '/files', 'task list', 'pr.ready']) {
      const w = eligibleWorld(); w.fail.add(fail);
      expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
    }
    const w = eligibleWorld(); w.hasMore = true;
    expect(codes(listOne(w).row)).toContain('DATA_UNAVAILABLE');
  });
});

describe('#5903 prod-preflight receipts bind to the exact head', () => {
  const receiptWorld = (receipt: Comment, marker = `prod-preflight: receipt ${RECEIPT_URL}`) => {
    const w = eligibleWorld();
    w.files.push({ f: 'prisma/migrations/20261202000000_x/migration.sql' });
    w.tasks = [buildTask(), completionTask({ description: `Frozen head: ${HEAD}\nprod-preflight: required\n${marker}` })];
    w.comments.push(receipt);
    return w;
  };

  it('a member\'s receipt comment on this PR naming the full head SHA clears it', () => {
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'MEMBER', body: `Prod preflight PASS.\nprod-preflight: ok ${HEAD}` })).row)).toEqual([]);
  });

  it('a member comment that names the head but records no passing preflight is not a receipt (local F3, security F2)', () => {
    for (const body of [`Preflight BLOCKED: no production check was run at ${HEAD}`, `**Frozen head: \`${HEAD}\`**`, `LOCAL APPROVE at ${HEAD}`]) {
      expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'MEMBER', body })).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    }
    // a failed preflight written as a marker is unreadable, so it holds the PR on its own as well
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'MEMBER', body: `prod-preflight: failed ${HEAD}` })).row)).toEqual(['MARKER_UNREADABLE', 'PREFLIGHT_NO_RECEIPT']);
  });

  it('the parser rejects a receipt for another head', () => {
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'MEMBER', body: `prod-preflight: ok ${OLD}` })).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    // the head in another line does not rescue an ok for another head
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'MEMBER', body: `At ${HEAD}:\nprod-preflight: ok ${OLD}` })).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    // an abbreviated SHA is no exact form: unreadable, and no receipt
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'MEMBER', body: `prod-preflight: ok ${HEAD.slice(0, 8)}` })).row)).toEqual(['MARKER_UNREADABLE', 'PREFLIGHT_NO_RECEIPT']);
  });

  it('a receipt by a non-member, on another PR, or to a missing comment does not count', () => {
    const pass = `prod-preflight: ok ${HEAD}`;
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'NONE', body: pass })).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID, assoc: 'MEMBER', body: pass }, `prod-preflight: receipt https://github.com/${REPO}/pull/1#issuecomment-${RECEIPT_ID}`)).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
    expect(codes(listOne(receiptWorld({ id: RECEIPT_ID + 1, assoc: 'MEMBER', body: pass })).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
  });

  it('a non-member\'s comment carries no marker at all: it can neither hold nor clear', () => {
    const w = eligibleWorld();
    w.comments.push({ id: 3, assoc: 'NONE', body: 'merge-hold: spam' });
    expect(codes(listOne(w).row)).toEqual([]);
    const v = receiptWorld({ id: RECEIPT_ID, assoc: 'NONE', body: `prod-preflight: ok ${HEAD}` }, 'prod-preflight: required');
    v.comments.push({ id: 4, assoc: 'NONE', body: `prod-preflight: receipt ${RECEIPT_URL}` });
    expect(codes(listOne(v).row)).toEqual(['PREFLIGHT_NO_RECEIPT']);
  });
});

describe('#5903 the marker parser (exported for the push guard, #5906)', () => {
  it('reads each exact form', () => {
    const m = train.parseMarkers(['merge-window: not 15-27', '* prod-preflight: required', `prod-preflight: receipt ${RECEIPT_URL}`, 'merge-hold: release order', 'unrelated: line'].join('\n'));
    expect(m).toMatchObject({ dumpWindow: true, preflightRequired: true, receipts: [RECEIPT_URL], holds: ['release order'], unreadable: [] });
    expect(train.parseMarkers(`prod-preflight: ok ${HEAD}`).oks).toEqual([HEAD]);
  });

  it('a marker in ordinary Markdown is read, not ignored (security P2-1)', () => {
    for (const line of [
      '`merge-hold: release order`', '**merge-hold:** release order', '**merge-hold**: release order', '> merge-hold: release order',
      '1. merge-hold: release order', '- [ ] merge-hold: release order', '+ merge-hold: release order', '_merge-hold: release order_',
      '> - **merge-hold:** release order',
    ]) {
      expect(train.parseMarkers(line)).toMatchObject({ holds: ['release order'], unreadable: [] });
      const w = eligibleWorld(); w.comments.push({ id: 9, assoc: 'MEMBER', body: line });
      expect(codes(listOne(w).row)).toEqual(['MERGE_HOLD']);
    }
    expect(train.parseMarkers('`prod-preflight: required`').preflightRequired).toBe(true);
    expect(train.parseMarkers(`**prod-preflight:** receipt ${RECEIPT_URL}`).receipts).toEqual([RECEIPT_URL]);
    // a decorated line that starts with a key but is no exact form is unreadable, so HELD, never ignored
    expect(train.parseMarkers('> **merge-window:** sometime').unreadable).toHaveLength(1);
    // prose that mentions a key mid-line stays ignored
    expect(train.parseMarkers('We said `merge-hold: x` last week.')).toMatchObject({ holds: [], unreadable: [] });
  });

  it('a dump-window marker is a condition on the push, not a HELD reason', () => {
    const w = eligibleWorld(); w.tasks = [buildTask(), completionTask({ description: `Frozen head: ${HEAD}\nmerge-window: not 15-27` })];
    const { row } = listOne(w);
    expect(row.status).toBe('ELIGIBLE');
    expect(row.conditions).toEqual(['merge-window: not 15-27 (no push at :15-:27)']);
  });
});

describe('#5903 the command line', () => {
  it('dispatches list, prints JSON, and refuses unknown commands and arguments', () => {
    const { run } = runnerFor(eligibleWorld());
    const out: string[] = [];
    const err: string[] = [];
    expect(train.main(['list', '--pr', String(N), '--operator', 'Xan', '--json'], { run, out: (s: string) => out.push(s), err: (s: string) => err.push(s) })).toBe(0);
    expect(JSON.parse(out[0])[0]).toMatchObject({ number: N, status: 'ELIGIBLE', head: HEAD });
    expect(train.main(['push'], { run, out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(train.main(['list', '--pr', 'x'], { run, out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(train.main(['list', '--bogus'], { run, out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
  });

  it('runs only gh and hadron, never git or a shell', () => {
    const { calls } = listOne(eligibleWorld());
    expect(new Set(calls.map((c) => c[0]))).toEqual(new Set(['gh', 'hadron']));
  });
});
