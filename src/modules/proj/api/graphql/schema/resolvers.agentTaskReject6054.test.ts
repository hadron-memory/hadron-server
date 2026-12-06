import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
/** #6054: assignee rejection parks the task and records its reason. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { pendingTaskWakes } from '../../../lib/agentTasks/taskWakes.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;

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

const asWorker = <T>(w: { id: string }, fn: () => Promise<T>): Promise<T> => runAsActor({ workerId: w.id, agentId: teamAgent.id }, fn);
const events = (taskId: string) => db.agentTeamEvent.findMany({ where: { taskId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const row = (id: string) => db.agentTask.findUniqueOrThrow({ where: { id } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'HandBack', urn: `hb-${n}.example` } });
  const admin = await db.user.create({ data: { githubId: 2_651_000 + n, githubUsername: `hb-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 2_652_000 + n, githubUsername: `hb-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  teamAgent = { id: (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id };
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `hb-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  const worker = (name: string) =>
    db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: mia.id },
      select: { id: true },
    });
  anne = await worker('Anne');
  liam = await worker('Liam');
  rook = await worker('Rook');
});

/** A task owned by Mia, assigned to Anne; started unless `start: false`. */
async function anneTask(opts: { start?: boolean } = {}) {
  const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Fix the widget', assignee: { worker: anne.id } } }, ctx(mia.id));
  if (opts.start !== false) await asWorker(anne, () => M.startAgentTask({}, { taskRef: t.id }, ctx(mia.id)));
  return t as { id: string };
}

/** Bind `w` in a live session of `family`, driven now, so the event-driven matcher sees it free for work. */
async function bind(w: { id: string }, family = 'codex') {
  const now = new Date();
  await db.session.create({ data: { id: generateId(), appId: app.id, workerId: w.id, agentId: teamAgent.id, family, startedAt: now, updatedAt: now } });
}

/** The comparable state of a task row plus its events: what "nothing changed" means. */
async function snapshot(id: string) {
  const { updatedAt: _u, ...r } = await row(id);
  return { r, ev: (await events(id)).map((e) => e.id) };
}

describe('#6054 reject task', () => {
  it.each([false, true])('parks a %s-started task without queueing, preserving the reason in one event', async (start) => {
    const t = await anneTask({ start });
    const before = (await events(t.id)).length;
    const result = await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'CANNOT_DO', text: 'Missing permission' } }, ctx(mia.id)));
    expect(result).toMatchObject({ status: 'backlog', assigneeWorkerId: null, assigneeUserId: null, startedAt: null });
    const fresh = (await events(t.id)).slice(before);
    expect(fresh.map(e => e.type)).not.toContain('assignment.queued');
    expect(fresh.filter(e => e.type === 'task.rejected').map(e => e.payload)).toEqual([{ code: 'cannot_do', text: 'Missing permission', workerRecipients: [] }]);
  });
  it('keeps existing requirements without excluding the rejecting worker', async () => {
    const t = await anneTask();
    await db.agentTask.update({ where: { id: t.id }, data: { requirements: { role: 'engineer', excludeWorkerIds: [rook.id] } } });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'CANNOT_DO' } }, ctx(mia.id)));
    expect((await row(t.id)).requirements).toEqual({ role: 'engineer', excludeWorkerIds: [rook.id] });
  });

  it('refuses another worker and leaves the task untouched', async () => {
    const t = await anneTask({ start: false });
    const before = await snapshot(t.id);
    await expectCode(asWorker(rook, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_NOT_ASSIGNEE');
    expect(await snapshot(t.id)).toEqual(before);
  });
  it('wakes the worker owner with the reason', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Review', owner: { worker: liam.id }, assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED', text: 'Not ready' } }, ctx(mia.id)));
    const wakes = await pendingTaskWakes(db, [liam.id, rook.id], new Date());
    expect(wakes.get(liam.id)).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: t.id, event: 'REJECTED', rejectionCode: 'refused', rejectionText: 'Not ready' })]));
    expect(wakes.get(rook.id) ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ taskId: t.id, event: 'REJECTED' })]));
  });

  it('refuses an unknown task without writing', async () => {
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: '01a00000000070008000000000000000', reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_NOT_FOUND');
  });
  it('rejects invalid reason before changing the task', async () => {
    const t = await anneTask({ start: false });
    const before = await snapshot(t.id);
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'BAD' } }, ctx(mia.id))), 'BAD_USER_INPUT');
    expect(await snapshot(t.id)).toEqual(before);
  });

  it('seals and deduplicates creator, owner, and root owner across later changes', async () => {
    const root = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Root', owner: { worker: rook.id }, assignee: { worker: liam.id } } }, ctx(mia.id));
    const child = await asWorker<{ id: string }>(liam, () => M.createAgentTask({}, { input: { appRef: app.id, parentTaskRef: root.id, title: 'Child', assignee: { worker: anne.id } } }, ctx(mia.id)));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: child.id, reason: { code: 'DUPLICATE', text: 'Already done' } }, ctx(mia.id)));
    await db.agentTask.update({ where: { id: root.id }, data: { ownerWorkerId: anne.id } });
    const wakes = await pendingTaskWakes(db, [liam.id, rook.id, anne.id], new Date());
    for (const w of [liam, rook]) expect((wakes.get(w.id) ?? []).filter(e => e.taskId === child.id && e.event === 'REJECTED')).toHaveLength(1);
    expect((wakes.get(anne.id) ?? []).filter(e => e.taskId === child.id && e.event === 'REJECTED')).toHaveLength(0);
  });

  it('only one of finish and reject succeeds', async () => {
    const t = await anneTask();
    const outcomes = await Promise.allSettled([
      asWorker(anne, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id))),
      asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id))),
    ]);
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect((await events(t.id)).filter(e => e.type === 'task.finished' || e.type === 'task.rejected')).toHaveLength(1);
  });
  it('exposes the operation and wake reason through GraphQL', () => {
    expect(typeDefs).toMatch(/rejectAgentTask\(taskRef: ID!, reason: AgentTaskHandBackInput!\): AgentTask!/);
    expect(typeDefs).toMatch(/rejectionCode: String/);
    expect(typeDefs).toMatch(/rejectionText: String/);
  });

  it('rejects through the GraphQL door', async () => {
    const t = await anneTask({ start: false });
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    await server.start();
    try {
      const res = await asWorker(anne, () => server.executeOperation({ query: `mutation($t: ID!, $r: AgentTaskHandBackInput!) { rejectAgentTask(taskRef: $t, reason: $r) { id status queued assignee { kind } } }`, variables: { t: t.id, r: { code: 'REFUSED', text: 'Not ready' } } }, { contextValue: ctx(mia.id) }));
      if (res.body.kind !== 'single') throw new Error('expected single result');
      expect(res.body.singleResult.errors).toBeUndefined();
      expect(res.body.singleResult.data?.rejectAgentTask).toMatchObject({ id: t.id, status: 'BACKLOG', queued: false, assignee: null });
    } finally { await server.stop(); }
  });

  it('lets a person assignee reject their task', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Person task', assignee: { user: mia.id } } }, ctx(mia.id));
    const result = await M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'OUT_OF_SCOPE' } }, ctx(mia.id));
    expect(result).toMatchObject({ status: 'backlog', assigneeUserId: null });
  });
  it('refuses an ended task for its assignee', async () => {
    const t = await anneTask();
    await asWorker(anne, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id)));
    const before = await snapshot(t.id);
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_ENDED');
    expect(await snapshot(t.id)).toEqual(before);
  });

  it('records a person-owned rejection without waking a worker', async () => {
    const t = await anneTask({ start: false });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED', text: 'Not ready' } }, ctx(mia.id)));
    const rejected = (await events(t.id)).filter(e => e.type === 'task.rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].payload).toMatchObject({ code: 'refused', text: 'Not ready', workerRecipients: [] });
    const wakes = await pendingTaskWakes(db, [anne.id, liam.id, rook.id], new Date());
    for (const w of [anne, liam, rook]) expect((wakes.get(w.id) ?? []).filter(e => e.event === 'REJECTED' && e.taskId === t.id)).toHaveLength(0);
  });

  it('keeps the rejected task parked while the freed worker can match other work', async () => {
    const queued = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Other work' } }, ctx(mia.id));
    const rejected = await anneTask({ start: false });
    await bind(anne);
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: rejected.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    expect(await row(rejected.id)).toMatchObject({ status: 'backlog', assigneeWorkerId: null });
    expect(await row(queued.id)).toMatchObject({ status: 'pending', assigneeWorkerId: anne.id });
  });

  it('leaves open children and their ownership untouched', async () => {
    const t = await anneTask();
    const child = await asWorker<{ id: string }>(anne, () => M.createAgentTask({}, { input: { appRef: app.id, parentTaskRef: t.id, title: 'Child', assignee: { worker: rook.id } } }, ctx(mia.id)));
    const before = await row(child.id);
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'OUT_OF_SCOPE' } }, ctx(mia.id)));
    expect(await row(child.id)).toEqual(before);
  });

  it.each(['reject', 'finish'] as const)('when %s waits first, only that move succeeds', async (firstMove) => {
    const t = await anneTask();
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>(r => { locked = r; });
    const holder = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM agent_tasks WHERE id = ${t.id} FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 30_000 });
    await isLocked;
    const reject = () => asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const finish = () => asWorker(anne, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id)));
    try {
      const first = firstMove === 'reject' ? reject() : finish();
      await waitForLockWaiters(1);
      const second = firstMove === 'reject' ? finish() : reject();
      await waitForLockWaiters(2);
      release();
      await holder;
      const [a, b] = await Promise.allSettled([first, second]);
      expect(a.status).toBe('fulfilled');
      expect(b.status).toBe('rejected');
      expect((await row(t.id)).status).toBe(firstMove === 'reject' ? 'backlog' : 'finished');
    } finally { release(); await holder; }
  });

  it('reports the rejected task to the external-id change feed', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Linked', externalId: 'item-6054', assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const plain = await anneTask({ start: false });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: plain.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    await vi.waitFor(async () => {
      const page = await (resolvers.Query as any).agentTaskExternalIdChanges({}, { appRef: app.id }, ctx(mia.id));
      expect(page.changes).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'REJECTED', externalId: 'item-6054', task: expect.objectContaining({ id: t.id, status: 'backlog' }) })]));
      expect(page.changes.some((change: { task: { id: string } }) => change.task.id === plain.id)).toBe(false);
    }, { timeout: 30000 });
  }, 35000);

});

async function waitForLockWaiters(n: number) {
  for (let i = 0; i < 200; i += 1) {
    const [{ waiting }] = await db.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*)::bigint AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (Number(waiting) >= n) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${n} lock waiters`);
}
