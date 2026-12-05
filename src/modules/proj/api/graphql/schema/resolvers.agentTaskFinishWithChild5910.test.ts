/**
 * #5910 (part of #5901) — `AgentTask.finishWithChild`: a task finished by its children. CHECKED T2 (Xenophon), spec FIT
 * by Vera: a new exception to hrn:node:hadronmemory.com:specs:cor:agt:050:08 ("only the assignee finishes a task").
 *
 * Holger's rulings (2026-12-02, relayed by Bo, verbatim in the issue body): all children finished (a cancelled child
 * does not count), per level (a parent is finished in turn only if it has the flag too), and the outcome, summary and
 * evidence are copied from the last child that finished, with a note.
 *
 * Gate pins: three-level chain top to bottom; parent without the flag woken as today; a cancelled child blocks; an
 * open child blocks; a BACKLOG child blocks (CHECKED condition 1); two children finishing concurrently finish the
 * parent once; zero children never; the flag off on every existing row; the review-seat rule not bypassed; the flag
 * refused to a properties-only assignee; an automatic finish ends no session; no owner-didn't-react alarm.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { pendingTaskWakes } from '../../../lib/agentTasks/taskWakes.js';
import { taskStallTick } from '../../../jobs/taskStallEvaluator.js';
import { finishParentsWithChildren, FINISHED_BY_CHILDREN_NOTE, TASK_SUMMARY_MAX } from './resolvers.agentTask.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected rejection with extensions.code=${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

let teamAgent: { id: string };
let app: { id: string };
let mia: { id: string };
let anne: { id: string };
let liam: { id: string };
let rook: { id: string };
let tess: { id: string };

const asWorker = <T>(w: { id: string }, fn: () => Promise<T>): Promise<T> => runAsActor({ workerId: w.id, agentId: teamAgent.id }, fn);
const row = (id: string) => db.agentTask.findUniqueOrThrow({ where: { id } });
const finishedEvents = (taskId: string) => db.agentTeamEvent.findMany({ where: { taskId, type: 'task.finished' } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'FinishWithChild', urn: `fwc-${n}.example` } });
  const admin = await db.user.create({ data: { githubId: 5_910_000 + n, githubUsername: `fwc-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 5_911_000 + n, githubUsername: `fwc-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  teamAgent = { id: (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id };
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `fwc-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  const worker = (name: string) =>
    db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: mia.id },
      select: { id: true },
    });
  anne = await worker('Anne');
  liam = await worker('Liam');
  rook = await worker('Rook');
  tess = await worker('Tess');
});

/** Mia's root task, assigned to Anne and started. */
async function root(finishWithChild: boolean) {
  const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Coordinate #42', assignee: { worker: anne.id }, finishWithChild } }, ctx(mia.id));
  await asWorker(anne, () => M.startAgentTask({}, { taskRef: t.id }, ctx(mia.id)));
  return t as { id: string };
}
/** A child of `parent`, created by the parent's assignee `by`, assigned to `to` and started unless told otherwise. */
async function child(parent: { id: string }, by: { id: string }, to: { id: string } | null, opts: { finishWithChild?: boolean; start?: boolean; backlog?: boolean } = {}) {
  const input: Record<string, unknown> = { parentTaskRef: parent.id, title: 'Child', finishWithChild: opts.finishWithChild ?? false };
  if (opts.backlog) input.status = 'BACKLOG';
  else if (to) input.assignee = { worker: to.id };
  const t: { id: string } = await asWorker(by, () => M.createAgentTask({}, { input }, ctx(mia.id)));
  if (to && !opts.backlog && opts.start !== false) await asWorker(to, () => M.startAgentTask({}, { taskRef: t.id }, ctx(mia.id)));
  return t as { id: string };
}
const finish = (w: { id: string }, t: { id: string }, result: Record<string, unknown> = { outcome: 'succeeded', summary: 'Merged.', evidence: 'https://example.test/pr/9' }) =>
  asWorker(w, () => M.finishAgentTask({}, { taskRef: t.id, result }, ctx(mia.id)));
const wakeEvents = async (w: { id: string }) => ((await pendingTaskWakes(db, [w.id], new Date())).get(w.id) ?? []).map((p) => ({ taskId: p.taskId, event: p.event }));

describe('#5910: the chain finishes top to bottom', () => {
  it('a three-level chain with the flag on every level finishes when the leaf finishes, each copying the leaf result with the note', async () => {
    const p = await root(true);
    const c = await child(p, anne, liam, { finishWithChild: true });
    const g = await child(c, liam, rook);
    await finish(rook, g);
    for (const t of [c, p]) {
      const r = await row(t.id);
      expect(r.status).toBe('finished');
      expect(r.resultOutcome).toBe('succeeded');
      expect(r.resultEvidence).toBe('https://example.test/pr/9');
      expect(r.resultSummary).toContain(FINISHED_BY_CHILDREN_NOTE);
      expect(r.resultSummary).toContain('Merged.');
      const ev = await finishedEvents(t.id);
      expect(ev).toHaveLength(1);
      // A system actor: no person, worker, agent, run or key.
      expect(ev[0]).toMatchObject({ actorUserId: null, actorWorkerId: null, actorAgentId: null, actorRunId: null, actorAppKeyId: null });
      expect(ev[0].payload).toMatchObject({ outcome: 'succeeded', finishedByChildTaskId: expect.any(String) });
    }
    expect((await finishedEvents(c.id))[0].payload).toMatchObject({ finishedByChildTaskId: g.id });
    expect((await finishedEvents(p.id))[0].payload).toMatchObject({ finishedByChildTaskId: c.id });
    // The owner and assignee wakes are skipped: each parent ended in the same transaction.
    expect(await wakeEvents(liam)).toEqual([]);
    expect(await wakeEvents(anne)).toEqual([]);
  });

  it('a child summary at the input limit is copied whole at every level, after the note (blind/local P2 at d5c9fc54)', async () => {
    const p = await root(true);
    const c = await child(p, anne, liam, { finishWithChild: true });
    const g = await child(c, liam, rook);
    const long = `${'x'.repeat(TASK_SUMMARY_MAX - 3)}END`;
    await finish(rook, g, { outcome: 'succeeded', summary: long, evidence: 'https://example.test/pr/9' });
    for (const t of [c, p]) {
      const s = (await row(t.id)).resultSummary ?? '';
      expect(s.startsWith(FINISHED_BY_CHILDREN_NOTE)).toBe(true);
      expect(s.endsWith(`\n\n${long}`)).toBe(true);
    }
  });

  it('per level: a parent without the flag is not finished and its owner is woken as today', async () => {
    const p = await root(true);
    const c = await child(p, anne, liam, { finishWithChild: false });
    const g = await child(c, liam, rook);
    await finish(rook, g);
    expect((await row(c.id)).status).toBe('started');
    expect((await row(p.id)).status).toBe('started');
    expect(await wakeEvents(liam)).toEqual([{ taskId: g.id, event: 'CHILD_FINISHED' }]);
  });

  it('the cascade stops at a flagged parent whose own parent lacks the flag, and that grandparent\'s owner is woken', async () => {
    const p = await root(false);
    const c = await child(p, anne, liam, { finishWithChild: true });
    const g = await child(c, liam, rook);
    await finish(rook, g);
    expect((await row(c.id)).status).toBe('finished');
    expect((await row(p.id)).status).toBe('started');
    expect(await wakeEvents(anne)).toEqual([{ taskId: c.id, event: 'CHILD_FINISHED' }]);
  });
});

describe('#5910: what blocks the automatic finish', () => {
  it('a cancelled child blocks it; the owner is woken as today', async () => {
    const c = await child(await root(false), anne, liam, { finishWithChild: true });
    const g1 = await child(c, liam, rook);
    const g2 = await child(c, liam, tess);
    await asWorker(liam, () => M.cancelAgentTask({}, { taskRef: g2.id }, ctx(mia.id)));
    await finish(rook, g1);
    expect((await row(c.id)).status).toBe('started');
    expect(await wakeEvents(liam)).toContainEqual({ taskId: g1.id, event: 'CHILD_FINISHED' });
  });

  it('one child still open blocks it', async () => {
    const c = await child(await root(false), anne, liam, { finishWithChild: true });
    const g1 = await child(c, liam, rook);
    await child(c, liam, tess);
    await finish(rook, g1);
    expect((await row(c.id)).status).toBe('started');
    expect(await wakeEvents(liam)).toEqual([{ taskId: g1.id, event: 'CHILD_FINISHED' }]);
  });

  it('a BACKLOG child blocks it (a backlog child is not finished); the owner is woken as today', async () => {
    const c = await child(await root(false), anne, liam, { finishWithChild: true });
    const g1 = await child(c, liam, rook);
    await child(c, liam, null, { backlog: true });
    await finish(rook, g1);
    expect((await row(c.id)).status).toBe('started');
    expect(await wakeEvents(liam)).toEqual([{ taskId: g1.id, event: 'CHILD_FINISHED' }]);
  });

  it('a parent that is not started (pending) is not finished', async () => {
    const p = await root(false);
    const c = await child(p, anne, liam, { finishWithChild: true, start: false });
    // The parent is pending; a child of a pending task can still be made and finished by its assignee.
    const g = await child(c, liam, rook);
    await finish(rook, g);
    expect((await row(c.id)).status).toBe('pending');
  });

  it('a parent with zero children is never finished by the rule', async () => {
    const c = await child(await root(false), anne, liam, { finishWithChild: true });
    const finished = await db.$transaction((tx) => finishParentsWithChildren(tx, { appId: app.id, parentTaskId: c.id, txCtx: ctx(mia.id), last: { id: 'none', resultOutcome: 'succeeded', resultSummary: null, resultEvidence: null } }));
    expect(finished).toEqual([]);
    expect((await row(c.id)).status).toBe('started');
  });

  it('a review seat with no verdict at its head is not finished silently: it stays started and its owner is woken', async () => {
    const c = await child(await root(false), anne, liam, { finishWithChild: true });
    await db.agentTeamEvent.create({ data: { appId: app.id, taskId: c.id, type: 'review.seat.assigned', payload: { slot: 'local', head: 'abc1234', supersedes: null } } });
    const g = await child(c, liam, rook);
    await finish(rook, g);
    expect((await row(c.id)).status).toBe('started');
    expect(await wakeEvents(liam)).toEqual([{ taskId: g.id, event: 'CHILD_FINISHED' }]);
  });
});

describe('#5910: concurrency, alarms, sessions', () => {
  it('two children finishing at once finish the parent exactly once', async () => {
    for (let i = 0; i < 3; i += 1) {
      const c = await child(await root(false), anne, liam, { finishWithChild: true });
      const g1 = await child(c, liam, rook);
      const g2 = await child(c, liam, tess);
      await Promise.all([
        finish(rook, g1, { outcome: 'succeeded', summary: 'From g1.', evidence: 'https://example.test/g1' }),
        finish(tess, g2, { outcome: 'partial', summary: 'From g2.', evidence: 'https://example.test/g2' }),
      ]);
      const r = await row(c.id);
      expect(r.status).toBe('finished');
      const ev = await finishedEvents(c.id);
      expect(ev).toHaveLength(1);
      // The parent copies the result of the child its event names, never the sibling's (blind P3 at d5c9fc54).
      const by = (ev[0].payload as { finishedByChildTaskId: string }).finishedByChildTaskId;
      expect([g1.id, g2.id]).toContain(by);
      const mine = by === g1.id ? { o: 'succeeded', s: 'From g1.', e: 'https://example.test/g1' } : { o: 'partial', s: 'From g2.', e: 'https://example.test/g2' };
      expect(r.resultOutcome).toBe(mine.o);
      expect(r.resultSummary?.endsWith(mine.s)).toBe(true);
      expect(r.resultEvidence).toBe(mine.e);
      expect(ev[0].payload).toMatchObject({ outcome: mine.o });
    }
  });

  it('a parent finished this way raises no owner-didn\'t-react alarm; its unflagged parent gets the normal one', async () => {
    const p = await root(false);
    const c = await child(p, anne, liam, { finishWithChild: true });
    const g = await child(c, liam, rook);
    await finish(rook, g);
    await taskStallTick(db, new Date(Date.now() + 120 * MIN));
    const alarms = await db.agentTeamEvent.findMany({ where: { appId: app.id, type: 'stall.owner-unreactive' } });
    // Vera's FIT (cor:agt:050:16): the auto-finished parent ended before any window ran; one level up, the unflagged
    // root's owner had the auto-finished task as a finished child and did not react, so it is alarmed as today.
    expect(alarms.map((a) => a.taskId)).toEqual([p.id]);
  });

  it('an automatic finish ends no session, even with closeSessionWhenDone set', async () => {
    const p = await root(false);
    const c: { id: string } = await asWorker(anne, () => M.createAgentTask({}, { input: { parentTaskRef: p.id, title: 'C', assignee: { worker: liam.id }, finishWithChild: true, closeSessionWhenDone: true } }, ctx(mia.id)));
    const now = new Date();
    await db.session.create({ data: { id: generateId(), appId: app.id, workerId: liam.id, agentId: teamAgent.id, family: 'claude', startedAt: now, updatedAt: now } });
    await asWorker(liam, () => M.startAgentTask({}, { taskRef: c.id }, ctx(mia.id)));
    const g = await child(c, liam, rook);
    await finish(rook, g);
    expect((await row(c.id)).status).toBe('finished');
    expect(await db.taskSessionEndRequest.findMany({ where: { taskId: c.id } })).toEqual([]);
  });
});

describe('#5910: setting the flag', () => {
  it('is off for a task created without it, and the column defaults to false', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Plain' } }, ctx(mia.id));
    expect((await row(t.id)).finishWithChild).toBe(false);
    const [col] = await db.$queryRaw<{ column_default: string; is_nullable: string }[]>`
      SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'agent_tasks' AND column_name = 'finish_with_child'`;
    expect(col).toEqual({ column_default: 'false', is_nullable: 'NO' });
  });

  it('the owner sets and clears it through updateAgentTask, recorded as an edit', async () => {
    const p = await root(false);
    await M.updateAgentTask({}, { taskRef: p.id, input: { finishWithChild: true } }, ctx(mia.id));
    expect((await row(p.id)).finishWithChild).toBe(true);
    const edits = await db.agentTeamEvent.findMany({ where: { taskId: p.id, type: 'task.edited' } });
    expect(edits.map((e) => e.payload)).toEqual([{ fields: ['finishWithChild'] }]);
    await M.updateAgentTask({}, { taskRef: p.id, input: { finishWithChild: null } }, ctx(mia.id));
    expect((await row(p.id)).finishWithChild).toBe(false);
  });

  it('an assignee who may only edit properties and references may NOT set it', async () => {
    const p = await root(false);
    await expectCode(asWorker(anne, () => M.updateAgentTask({}, { taskRef: p.id, input: { finishWithChild: true } }, ctx(mia.id))), 'TASK_NOT_OWNER');
    await expectCode(asWorker(anne, () => M.updateAgentTask({}, { taskRef: p.id, input: { properties: { a: 1 }, finishWithChild: true } }, ctx(mia.id))), 'TASK_NOT_OWNER');
    expect((await row(p.id)).finishWithChild).toBe(false);
  });

  it('a non-boolean is refused', async () => {
    const p = await root(false);
    await expectCode(M.updateAgentTask({}, { taskRef: p.id, input: { finishWithChild: 'yes' } }, ctx(mia.id)), 'BAD_USER_INPUT');
    await expectCode(M.createAgentTask({}, { input: { appRef: app.id, title: 'X', finishWithChild: 'yes' } }, ctx(mia.id)), 'BAD_USER_INPUT');
  });

  it('a clone copies it unless overridden', async () => {
    const p = await root(true);
    const copy = await M.cloneAgentTask({}, { taskRef: p.id, input: {} }, ctx(mia.id));
    expect((await row(copy.id)).finishWithChild).toBe(true);
    const off = await M.cloneAgentTask({}, { taskRef: p.id, input: { finishWithChild: false } }, ctx(mia.id));
    expect((await row(off.id)).finishWithChild).toBe(false);
    // Explicit null keeps the source's flag, as omission does (the documented clone rule; blind P3 at d5c9fc54).
    const nul = await M.cloneAgentTask({}, { taskRef: p.id, input: { finishWithChild: null } }, ctx(mia.id));
    expect((await row(nul.id)).finishWithChild).toBe(true);
  });
});
