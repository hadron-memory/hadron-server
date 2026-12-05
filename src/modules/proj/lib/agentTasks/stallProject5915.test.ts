/**
 * #5915 — a project raises no no-progress alarm.
 *
 * (Holger, 2026-12-02: QBZ answered A, and "Yes" to the probe.) The project marker is `isProject` (cor:agt:050:01), not a
 * task inside a project. Only the no-progress alarm is exempt (cor:agt:050:15 Exceptions, Proposed), so an exempt project's
 * assignee is not marked for it (cor:agt:060:07); the not-started, finish-by and owner-unreactive alarms still apply to a
 * project, and its children raise their own. Same cast and clock as stall.test.ts.
 */
import { settledTeamEventQueries, useTeamEventHorizonTimeout } from '../../../../shared/test/teamEventHorizon.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { taskStallTick } from '../../jobs/taskStallEvaluator.js';
import { evaluateStalls, isSerializationFailure, raiseStallAlarm, stallCandidates, STALL_EVENT_TYPE, STALL_RULES, STALL_WINDOW_DEFAULTS, wakeDueOwners } from './stall.js';
import { ALARM_EVENT_TYPES } from './events.js';
import { mergeUsers } from '../../../../shared/test/mergeConsent.js';
import { loadAvailableForWork } from './availability.js';
useTeamEventHorizonTimeout(); // #4316: this file waits on the horizon; its own 30 s timeout, not an import side effect.

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const M = resolvers.Mutation as any;
const Q = settledTeamEventQueries(resolvers.Query, db) as any;

const DAY = '2026-10-09';
/** `at('10:15')` — a moment on the scenario day, UTC; seconds and ms allowed (`'10:14:59.999'`). */
const at = (hhmm: string): Date => new Date(`${DAY}T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}Z`);
const MINUTE = 60_000;

function ctx(userId?: string): Context {
  return { db, userId, roles: ['READER'] };
}

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected rejection with extensions.code=${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

let app: { id: string };
let agentId: string;
let admin: { id: string };
let mia: { id: string };
let outsider: { id: string };
let ada: { id: string };
let anne: { id: string };
let rook: { id: string };
let liam: { id: string };

const asWorker = (w: { id: string }, fn: () => Promise<any>): Promise<any> =>
  runAsActor({ workerId: w.id, agentId }, fn);

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Stall', urn: `stall-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 300_000 + n, githubUsername: `st-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 400_000 + n, githubUsername: `st-mia-${n}`, roles: ['READER'] } });
  outsider = await db.user.create({ data: { githubId: 500_000 + n, githubUsername: `st-out-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  agentId = agent.id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `stall-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  const worker = (name: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), heldByUserId: mia.id }, select: { id: true } });
  ada = await worker('Ada');
  anne = await worker('Anne');
  rook = await worker('Rook');
  liam = await worker('Liam');
});

/** The fixture's one App manager (an org ADMIN): every alarm chain ends with it (cor:agt:050:25, #1761). */
const manager = () => ({ userId: admin.id, via: 'manager' });

// ── Fixtures with explicit times ──────────────────────────────────────────

type TaskData = Record<string, unknown>;

/** A task row written directly, so every timestamp is the scenario's. */
async function task(data: TaskData) {
  return db.agentTask.create({
    data: { appId: app.id, title: 'T', createdAt: at('09:00'), ...data },
    select: { id: true },
  });
}

/** Anne's assigned task, owned by Ada, assigned at `assignedAt`. */
const assignedToAnne = (assignedAt: string, extra: TaskData = {}) =>
  task({ ownerWorkerId: ada.id, assigneeWorkerId: anne.id, assignedAt: at(assignedAt), createdAt: at(assignedAt), ...extra });

/** Anne's started task, owned by Ada. */
const startedByAnne = (startedAt: string, extra: TaskData = {}) =>
  assignedToAnne('09:30', { status: 'started', startedAt: at(startedAt), ...extra });

/** A Hadron call by `w` through its worker session at `t` (cor:agt:050:12). */
async function drive(w: { id: string }, t: string) {
  await db.session.create({
    data: { id: generateId(), appId: app.id, workerId: w.id, agentId, startedAt: at(t), updatedAt: at(t) },
  });
}

/** A still-working note on the task at `t` (a `task.progress` event, cor:agt:050:12). */
async function note(taskId: string, t: string, by: { id: string } = anne) {
  await db.agentTeamEvent.create({
    data: { appId: app.id, taskId, type: 'task.progress', actorWorkerId: by.id, createdAt: at(t) },
  });
}

const tick = (t: string) => taskStallTick(db, at(t));
const alarms = (type?: string) =>
  db.agentTeamEvent.findMany({
    // The four stall rules' alarms: #2755's task-less dark-worker alarm is pinned in darkWorker2755.test.ts.
    where: { severity: 'alarm', type: type ?? { notIn: ['alarm.dark-worker', 'team.dark'] } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
const wakes = (eventId: string) => db.agentTeamAlarmSchedule.findMany({ where: { eventId }, orderBy: { chainIndex: 'asc' } });


describe('#5915 a project raises no no-progress alarm', () => {
  it('(a) a STARTED isProject task with no progress past the window raises no stall.no-progress and leaves its assignee available', async () => {
    await startedByAnne('09:30', { isProject: true });
    await tick('10:29');
    await tick('10:31');
    await tick('12:00');
    expect(await alarms(STALL_EVENT_TYPE['no-progress'])).toEqual([]);
    expect(await db.workerAvailability.findUnique({ where: { workerId: anne.id } })).toBeNull();
  });

  it('(b) the same project, assigned and not started, still raises stall.not-started and marks its assignee', async () => {
    await assignedToAnne('09:30', { isProject: true });
    await tick('09:50');
    const [a] = await alarms(STALL_EVENT_TYPE['not-started']);
    expect(a).toBeTruthy();
    expect(await db.workerAvailability.findUnique({ where: { workerId: anne.id } })).toMatchObject({ state: 'unavailable', reason: 'stalled', setBy: 'stall-rule' });
  });

  it('(c) a non-project started task (a child of a project) still raises no-progress and marks', async () => {
    const project = await startedByAnne('09:30', { isProject: true });
    await task({ parentTaskId: project.id, ownerWorkerId: ada.id, assigneeWorkerId: anne.id, assignedAt: at('09:35'), status: 'started', startedAt: at('09:40') });
    await tick('10:41');
    expect(await alarms(STALL_EVENT_TYPE['no-progress'])).toHaveLength(1);
    expect(await db.workerAvailability.findUnique({ where: { workerId: anne.id } })).toMatchObject({ state: 'unavailable', reason: 'stalled' });
  });

  it('(d) a child of a project raises its own no-progress alarm', async () => {
    const project = await startedByAnne('09:30', { isProject: true });
    const child = await task({ parentTaskId: project.id, ownerWorkerId: anne.id, assigneeWorkerId: rook.id, assignedAt: at('09:35'), status: 'started', startedAt: at('09:40') });
    await tick('10:41');
    const alarmsOf = await alarms(STALL_EVENT_TYPE['no-progress']);
    expect(alarmsOf.map((e) => e.taskId)).toEqual([child.id]);
    expect(await db.workerAvailability.findUnique({ where: { workerId: anne.id } })).toBeNull();
  });

  it('(e) a project with a passed finish-by time still raises the finish-by alarm', async () => {
    await startedByAnne('09:30', { isProject: true, finishBy: at('10:00') });
    await tick('10:01');
    expect(await alarms(STALL_EVENT_TYPE['finish-by'])).toHaveLength(1);
  });

  it('(f) a project whose finished child its assignee has not reacted to still raises owner-unreactive', async () => {
    const project = await assignedToAnne('09:00', { isProject: true, status: 'started', startedAt: at('09:10') });
    await task({ parentTaskId: project.id, ownerWorkerId: anne.id, assigneeWorkerId: rook.id, assignedAt: at('09:20'), status: 'finished', startedAt: at('09:30'), finishedAt: at('10:00'), resultOutcome: 'succeeded' });
    await drive(anne, '09:45');
    await tick('10:21');
    expect(await alarms(STALL_EVENT_TYPE['owner-unreactive'])).toHaveLength(1);
  });
});
