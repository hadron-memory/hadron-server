import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * An Agent's open-task limit (`Agent.openTaskLimit`; free for work, cor:agt:060:05; Holger's direction of 2026-12-01).
 *
 * The matcher gave a task only to a worker that held NO pending or started task. A role whose work is mostly waiting
 * (a completion manager waiting on a merge queue) then takes one task at a time, however many are queued. The Agent now
 * states how many open tasks the matcher may let one of its workers hold. 1, the default, is the rule as it was.
 *
 * What these pin:
 *   - the default is unchanged: one open task and the matcher gives no other;
 *   - under a higher limit the matcher assigns while the worker holds FEWER open tasks than the limit, and stops at it,
 *     counting pending and started tasks alike;
 *   - the bound is re-read under the worker lock (`stillFreeAs`), so a stale snapshot cannot push a worker past it;
 *   - the limit is read from the Agent the worker's open session was bound under, as `usesTasks` is (#2458);
 *   - lowering the limit takes no task away; another Agent's workers keep their own limit;
 *   - the setting's surface: createAgent / updateAgent accept 1 to 100, refuse anything else, and the column refuses it too.
 *
 * Cast: Baloo and Liam are reviewers of the Team Agent, bound as claude.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { __matcherTesting, loadWorkerWorkStates, matchQueuedTasks, parseRequirements, skipReasonsOf } from './matcher.js';
import { loadTeamRoster } from './roster.js';

const M = resolvers.Mutation as any;

const DAY = '2026-12-01';
const at = (hhmm: string): Date => new Date(`${DAY}T${hhmm}:00Z`);
const SONNET = 'claude-sonnet-5-5';

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] });

let org: { id: string };
let admin: { id: string };
let app: { id: string };
let agentId: string;
let mia: { id: string };
let baloo: { id: string };
let liam: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Limit', urn: `limit-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 800_000 + n, githubUsername: `ol-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 900_000 + n, githubUsername: `ol-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `limit-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  baloo = await worker('Baloo', 'reviewer');
  liam = await worker('Liam', 'reviewer');
});

function worker(name: string, role: string, ofAgent: string = agentId) {
  return db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: ofAgent, name, slug: name.toLowerCase(), role, heldByUserId: mia.id },
    select: { id: true },
  });
}

function bind(w: { id: string }, extra: Record<string, unknown> = {}) {
  return db.session.create({
    data: { id: generateId(), appId: app.id, workerId: w.id, agentId, family: 'claude', llmModel: SONNET, startedAt: at('11:00'), updatedAt: at('11:00'), ...extra },
    select: { id: true },
  });
}

function queued(requirements: Prisma.InputJsonObject = { role: 'reviewer' }, extra: Record<string, unknown> = {}) {
  return db.agentTask.create({
    data: { appId: app.id, title: 'Review', ownerUserId: mia.id, createdAt: at('10:00'), requirements, ...extra },
    select: { id: true, appId: true, requirements: true, closeSessionWhenDone: true, createdByWorkerId: true },
  });
}

/** An open task the worker already holds: pending by default, or started. */
const holds = (w: { id: string }, status: 'pending' | 'started' = 'pending', extra: Record<string, unknown> = {}) =>
  db.agentTask.create({
    data: {
      appId: app.id, title: 'Held', ownerUserId: mia.id, assigneeWorkerId: w.id, assignedAt: at('10:30'), createdAt: at('10:30'),
      status, ...(status === 'started' ? { startedAt: at('10:40') } : {}), ...extra,
    },
  });

const setLimit = (n: number, ofAgent: string = agentId) => db.agent.update({ where: { id: ofAgent }, data: { openTaskLimit: n } });
const assigneeOf = async (taskId: string) =>
  (await db.agentTask.findUniqueOrThrow({ where: { id: taskId }, select: { assigneeWorkerId: true } })).assigneeWorkerId;
const openCount = (w: { id: string }) => db.agentTask.count({ where: { assigneeWorkerId: w.id, status: { in: ['pending', 'started'] } } });
const run = () => matchQueuedTasks(db, at('11:01'), { appId: app.id });

describe('open-task limit: the default is the rule as it was', () => {
  it('a new Agent has a limit of 1', async () => {
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId }, select: { openTaskLimit: true } })).openTaskLimit).toBe(1);
  });

  it('limit 1: a worker that holds one open task is given no other', async () => {
    await bind(baloo);
    await holds(baloo);
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
  });
});

describe('open-task limit above 1', () => {
  it('assigns to a worker that holds fewer open tasks than the limit', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo);
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBe(baloo.id);
    expect(await openCount(baloo)).toBe(2);
  });

  it('stops at the limit, counting pending and started tasks alike', async () => {
    await setLimit(2);
    await bind(baloo);
    await holds(baloo, 'pending');
    await holds(baloo, 'started');
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await openCount(baloo)).toBe(2);
  });

  it('fills one worker to its limit over successive passes and never past it', async () => {
    await setLimit(3);
    await bind(baloo);
    const tasks = [await queued(), await queued(), await queued(), await queued()];
    for (let i = 0; i < 6; i++) await run();
    expect(await openCount(baloo)).toBe(3);
    expect((await Promise.all(tasks.map((t) => assigneeOf(t.id)))).filter((a) => a === null)).toHaveLength(1);
  });

  it('spreads queued tasks over the workers that have room', async () => {
    await setLimit(3);
    await bind(baloo);
    await bind(liam);
    const tasks = [await queued(), await queued(), await queued()];
    for (let i = 0; i < 3; i++) await run();
    expect((await Promise.all(tasks.map((t) => assigneeOf(t.id)))).every((a) => a !== null)).toBe(true);
    expect([await openCount(baloo), await openCount(liam)].sort()).toEqual([1, 2]);
  });

  it('the bound is re-read under the worker lock: a stale snapshot cannot push a worker past its limit', async () => {
    await setLimit(2);
    await bind(baloo);
    await holds(baloo);
    await holds(baloo, 'started');
    const task = await queued();
    // The pass's snapshot said "free as claude"; the deciding re-read must refuse.
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    expect(await assigneeOf(task.id)).toBeNull();
  });

  it('the same attempt assigns while the worker is under its limit', async () => {
    await setLimit(2);
    await bind(baloo);
    await holds(baloo);
    const task = await queued();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('assigned');
    expect(await assigneeOf(task.id)).toBe(baloo.id);
  });

  it('the work state says so: free with room, HOLDS_TASK only at the limit', async () => {
    await setLimit(2);
    await bind(baloo);
    await holds(baloo);
    const stateOf = async () => (await loadWorkerWorkStates(db, app.id, at('11:01'), { bySession: true })).find((w) => w.id === baloo.id)!;
    const req = parseRequirements({ role: 'reviewer' });
    let st = await stateOf();
    expect(st).toMatchObject({ openTaskCount: 1, openTaskLimit: 2, free: true, freeApartFromFamily: true });
    expect(skipReasonsOf(req, st, [], false)).not.toContain('HOLDS_TASK');
    await holds(baloo);
    st = await stateOf();
    expect(st).toMatchObject({ openTaskCount: 2, openTaskLimit: 2, free: false, freeApartFromFamily: false });
    expect(skipReasonsOf(req, st, [], false)).toContain('HOLDS_TASK');
  });

  it('lowering the limit takes no task away and stops further matches', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo);
    await holds(baloo);
    await setLimit(1);
    const task = await queued();
    await run();
    expect(await openCount(baloo)).toBe(2);
    expect(await assigneeOf(task.id)).toBeNull();
  });

  it("another Agent's workers keep their own limit", async () => {
    const other = (await M.createAgent({}, { orgRef: org.id, name: 'Other Agent' }, ctx(admin.id))).id as string;
    await setLimit(3);
    const kit = await worker('Kit', 'tester', other);
    await bind(kit, { agentId: other });
    await holds(kit);
    const task = await queued({ role: 'tester' });
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
  });

  it("reads the limit of the Agent the worker's open session was bound under (#2458)", async () => {
    const other = (await M.createAgent({}, { orgRef: org.id, name: 'Session Agent' }, ctx(admin.id))).id as string;
    await setLimit(3, other);
    // Baloo's live row is the Team Agent's (limit 1); its open session was bound under the other Agent, as a reviewer.
    await bind(baloo, { agentId: other, role: 'reviewer' });
    await holds(baloo);
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBe(baloo.id);
  });

  it("and the reverse: a session bound under a limit-1 Agent is not judged by the live row's higher limit", async () => {
    const other = (await M.createAgent({}, { orgRef: org.id, name: 'Session Agent' }, ctx(admin.id))).id as string;
    await setLimit(3);
    await bind(baloo, { agentId: other, role: 'reviewer' });
    await holds(baloo);
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
  });
});

describe('open-task limit: every reader reports the capacity the matcher uses (review F1)', () => {
  const stateOf = async (w: { id: string }, opts?: { bySession: true }) => (await loadWorkerWorkStates(db, app.id, at('11:01'), opts)).find((x) => x.id === w.id)!;
  const rosterFree = async (w: { id: string }) => (await loadTeamRoster(db, app.id, at('11:01'))).find((r) => r.workerId === w.id)!.free;

  it("a session bound under a higher-limit Agent: the roster's read says free, as the matcher's does", async () => {
    const other = (await M.createAgent({}, { orgRef: org.id, name: 'Session Agent' }, ctx(admin.id))).id as string;
    await setLimit(3, other);
    await bind(baloo, { agentId: other, role: 'reviewer' });
    await holds(baloo);
    expect((await stateOf(baloo, { bySession: true })).free).toBe(true);
    expect(await stateOf(baloo)).toMatchObject({ free: true, openTaskLimit: 3 });
    expect(await rosterFree(baloo)).toBe(true);
  });

  it('and the reverse: the live row has the higher limit, and no reader calls the worker free', async () => {
    const other = (await M.createAgent({}, { orgRef: org.id, name: 'Session Agent' }, ctx(admin.id))).id as string;
    await setLimit(3);
    await bind(baloo, { agentId: other, role: 'reviewer' });
    await holds(baloo);
    expect((await stateOf(baloo, { bySession: true })).free).toBe(false);
    expect(await stateOf(baloo)).toMatchObject({ free: false, openTaskLimit: 1 });
    expect(await rosterFree(baloo)).toBe(false);
  });
});

describe('open-task limit: a task that ends the session when done never shares a worker (review F2)', () => {
  const ending = { closeSessionWhenDone: true };

  it('a session-ending task is not given to a worker that holds another task, by the pass or under the lock', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo);
    const task = await queued({ role: 'reviewer' }, ending);
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    expect(await assigneeOf(task.id)).toBeNull();
  });

  it('it is given to a worker that holds none', async () => {
    await setLimit(3);
    await bind(baloo);
    const task = await queued({ role: 'reviewer' }, ending);
    await run();
    expect(await assigneeOf(task.id)).toBe(baloo.id);
  });

  it('the other order: a worker that holds a session-ending task is given no other, by the pass or under the lock', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo, 'started', ending);
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    const st = (await loadWorkerWorkStates(db, app.id, at('11:01'), { bySession: true })).find((w) => w.id === baloo.id)!;
    expect(st).toMatchObject({ openTaskCount: 1, openTaskLimit: 3, holdsSessionEndingTask: true, free: false, freeApartFromFamily: false });
    expect(skipReasonsOf(parseRequirements({ role: 'reviewer' }), st, [], false)).toContain('HOLDS_TASK');
  });

  it('a session-ending task the worker cannot take does not cost it the next task of the same pass', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo);
    const first = await queued({ role: 'reviewer' }, { ...ending, createdAt: at('09:00') });
    const second = await queued();
    await run();
    expect(await assigneeOf(first.id)).toBeNull();
    expect(await assigneeOf(second.id)).toBe(baloo.id);
  });

  it('a flag read under the lock wins over the one the pass saw', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo);
    const task = await queued();
    await db.agentTask.update({ where: { id: task.id }, data: ending });
    // `task` still says closeSessionWhenDone false, as a pass that loaded it earlier would.
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
  });

  it('the flag set AFTER the deciding read, before the write: the assignment is lost, not made (review F2 delta)', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo);
    const task = await queued();
    // The hook runs after the worker lock and the re-check, before the guarded update: the edit commits in between.
    const outcome = await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {
      afterWorkerCheck: async () => { await db.agentTask.update({ where: { id: task.id }, data: ending }); },
    });
    expect(outcome).toBe('task-gone');
    expect(await assigneeOf(task.id)).toBeNull();
    // The next pass judges the task as it now is: Baloo holds a task, so it stays queued.
    await run();
    expect(await assigneeOf(task.id)).toBeNull();
    expect(await openCount(baloo)).toBe(1);
  });

  it('and the flag cleared in that same gap loses the write too, then the next pass assigns', async () => {
    await setLimit(3);
    await bind(baloo);
    const task = await queued({ role: 'reviewer' }, ending);
    const outcome = await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {
      afterWorkerCheck: async () => { await db.agentTask.update({ where: { id: task.id }, data: { closeSessionWhenDone: false } }); },
    });
    expect(outcome).toBe('task-gone');
    await run();
    expect(await assigneeOf(task.id)).toBe(baloo.id);
  });

  it('tasks that do not end the session still share a worker', async () => {
    await setLimit(3);
    await bind(baloo);
    await holds(baloo);
    const task = await queued();
    await run();
    expect(await assigneeOf(task.id)).toBe(baloo.id);
  });
});

describe('open-task limit: the setting', () => {
  const limitOf = async (id: string) => (await db.agent.findUniqueOrThrow({ where: { id }, select: { openTaskLimit: true } })).openTaskLimit;

  it('updateAgent sets it, and the Agent reads it back', async () => {
    const updated = await M.updateAgent({}, { ref: agentId, openTaskLimit: 5 }, ctx(admin.id));
    expect(updated.openTaskLimit).toBe(5);
    expect(await limitOf(agentId)).toBe(5);
  });

  it('omitted or null leaves it unchanged', async () => {
    await setLimit(4);
    await M.updateAgent({}, { ref: agentId, description: 'x' }, ctx(admin.id));
    expect(await limitOf(agentId)).toBe(4);
    await M.updateAgent({}, { ref: agentId, openTaskLimit: null }, ctx(admin.id));
    expect(await limitOf(agentId)).toBe(4);
  });

  it('refuses anything but a whole number from 1 to 100', async () => {
    for (const bad of [0, -1, 1.5, 101, Number.NaN]) {
      await expect(M.updateAgent({}, { ref: agentId, openTaskLimit: bad }, ctx(admin.id)), String(bad)).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    }
    expect(await limitOf(agentId)).toBe(1);
  });

  it('createAgent takes it, and refuses a bad one', async () => {
    const made = await M.createAgent({}, { orgRef: org.id, name: 'Waiter', openTaskLimit: 10 }, ctx(admin.id));
    expect(await limitOf(made.id)).toBe(10);
    await expect(M.createAgent({}, { orgRef: org.id, name: 'Bad', openTaskLimit: 0 }, ctx(admin.id))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  it('only whoever manages the Agent may set it', async () => {
    await expect(M.updateAgent({}, { ref: agentId, openTaskLimit: 5 }, ctx(mia.id))).rejects.toThrow();
    expect(await limitOf(agentId)).toBe(1);
  });

  it('the column refuses a value outside 1 to 100', async () => {
    for (const bad of [0, 101]) {
      await expect(db.$executeRaw`UPDATE agents SET open_task_limit = ${bad} WHERE id = ${agentId}`, String(bad)).rejects.toThrow(/chk_agents_open_task_limit/);
    }
  });
});
