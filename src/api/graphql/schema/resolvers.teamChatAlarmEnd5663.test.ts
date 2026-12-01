/**
 * #5663 (cor:agt:050:20, :13, :12; cor:dmo:080:02) — a team-chat delivery that is a task holder's first activity after a
 * stall alarm ends the alarm's episode AT THAT DELIVERY, and keeps saying so afterwards.
 *
 * Since #5606 a delivery records no `read` usage event, only the session heartbeat, a latest-value column. The recorded
 * episode end (`endedAlarmEpisodeInstants`) takes the holder's FIRST activity, so a later heartbeat moved it, and a
 * session that was later auto-expired (whose heartbeat is not counted) left no instant at all.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { workerSlugBase } from '../../../lib/workerSlug.js';
import { endedAlarmEpisodeInstants, alarmEpisodeKey } from '../../../lib/agentTasks/stall.js';
import { touchLiveSession } from '../../../lib/sessionActivity.js';
import { resolvers, type Context } from './resolvers.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
vi.mock('../../../lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ctx = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;

const HOUR = 3_600_000;
const ago = (h: number): Date => new Date(Date.now() - h * HOUR);
const pause = () => new Promise((r) => setTimeout(r, 15));

let member: { id: string };
let appId: string;
let agentId: string;
let leadId: string;

beforeEach(async () => {
  await cleanDb(db);
  const n = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'ae-org', urn: `ae-org-${n}.com` } });
  const admin = await db.user.create({ data: { id: generateId(), githubId: 56_631, githubUsername: `ae-admin-${n}`, roles: ['READER'] } });
  member = await db.user.create({ data: { id: generateId(), githubId: 56_632, githubUsername: `ae-member-${n}`, handle: `ae-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  agentId = agent.id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId: member.id, role: 'member' } });
  await serveEveryAgent(db);
  leadId = (await worker('Lead')).id;
  await M.createTeamChatMessage({}, { appRef: appId, body: 'hello team' }, ctx(member.id));
});

const worker = (name: string) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: workerSlugBase(name) } });

/** A worker and its open session, silent for two hours (still live inside the 24 h idle window). */
async function holder(name = 'Iris'): Promise<{ workerId: string; sessionId: string }> {
  const w = await worker(name);
  const sessionId = generateId();
  await db.session.create({ data: { id: sessionId, appId, userId: member.id, agentId, workerId: w.id, startedAt: ago(5), updatedAt: ago(2) } });
  return { workerId: w.id, sessionId };
}

type Alarm = { appId: string; taskId: string; type: string; episodeStart: Date; raisedAt: Date };

/** A started task the worker holds, with a no-progress alarm raised an hour ago. */
async function noProgressAlarm(workerId: string, raisedAt = ago(1)): Promise<Alarm> {
  const task = await db.agentTask.create({
    data: { appId, title: 'T', ownerWorkerId: leadId, assigneeWorkerId: workerId, assignedAt: ago(3), startedAt: ago(3), status: 'started', closeSessionWhenDone: false },
  });
  return raise(task.id, 'stall.no-progress', ago(3), raisedAt);
}

/** An open parent the worker holds whose child ended unreacted, with the owner-unreactive alarm raised an hour ago. */
async function ownerUnreactiveAlarm(workerId: string): Promise<Alarm> {
  const parent = await db.agentTask.create({
    data: { appId, title: 'P', ownerWorkerId: leadId, assigneeWorkerId: workerId, assignedAt: ago(4), startedAt: ago(4), status: 'started', closeSessionWhenDone: false },
  });
  await db.agentTask.create({
    data: { appId, title: 'C', parentTaskId: parent.id, ownerWorkerId: workerId, assigneeWorkerId: leadId, assignedAt: ago(4), startedAt: ago(4), status: 'finished', resultOutcome: 'succeeded', finishedAt: ago(1.5), closeSessionWhenDone: false },
  });
  return raise(parent.id, 'stall.owner-unreactive', ago(1.5), ago(1));
}

async function raise(taskId: string, type: string, episodeStart: Date, raisedAt: Date): Promise<Alarm> {
  await db.agentTeamEvent.create({ data: { appId, taskId, type, severity: 'alarm', episodeStart, createdAt: raisedAt, chain: [] } });
  return { appId, taskId, type, episodeStart, raisedAt };
}

/** The holder reads team chat through its session; returns the bounds of the delivery. */
async function deliver(sessionId: string, args: Record<string, unknown> = {}): Promise<{ from: number; to: number }> {
  const from = Date.now();
  const page = await Q.teamChatMessages({}, { appRef: appId, ...args }, ctx(member.id, { sessionId }));
  const to = Date.now();
  expect(page.total).toBeGreaterThan(0);
  await pause();
  return { from, to };
}

const finish = (taskId: string) =>
  db.agentTask.update({ where: { id: taskId }, data: { status: 'finished', resultOutcome: 'succeeded', finishedAt: new Date() } });

async function endOf(alarm: Alarm): Promise<number> {
  const ends = await endedAlarmEpisodeInstants(db, [alarm], new Date());
  const at = ends.get(alarmEpisodeKey(alarm.taskId, alarm.type, alarm.episodeStart));
  expect(at).toBeDefined();
  return at!.getTime();
}

function expectAt(at: number, d: { from: number; to: number }) {
  expect(at).toBeGreaterThanOrEqual(d.from);
  expect(at).toBeLessThanOrEqual(d.to);
}

describe('#5663: the recorded episode end is the delivery that was the first activity (RED on main)', () => {
  it('A: no-progress — a delivery at T1, other session activity at T2, then the finish: the end is T1', async () => {
    const h = await holder();
    const alarm = await noProgressAlarm(h.workerId);
    const t1 = await deliver(h.sessionId);
    await touchLiveSession(db, h.sessionId); // T2
    await pause();
    await finish(alarm.taskId);
    expectAt(await endOf(alarm), t1);
  });

  it('B: an auto-expiry stamp on the session when it reads — the end is T1, not the row fallback', async () => {
    const h = await holder();
    const alarm = await noProgressAlarm(h.workerId);
    await db.session.update({ where: { id: h.sessionId }, data: { autoExpiredAt: ago(1), updatedAt: ago(2) } });
    const t1 = await deliver(h.sessionId);
    await finish(alarm.taskId);
    expectAt(await endOf(alarm), t1);
  });

  it('B2: a session reaped after the delivery (its heartbeat overwritten) — the end stays T1', async () => {
    const h = await holder();
    const alarm = await noProgressAlarm(h.workerId);
    const t1 = await deliver(h.sessionId);
    const reaped = new Date();
    await db.session.update({ where: { id: h.sessionId }, data: { endedAt: reaped, autoExpiredAt: reaped, updatedAt: reaped, endReason: 'expired' } });
    await pause();
    await finish(alarm.taskId);
    expectAt(await endOf(alarm), t1);
  });

  it('owner-unreactive — the holder reads at T1, is active again at T2: the end is T1', async () => {
    const h = await holder();
    const alarm = await ownerUnreactiveAlarm(h.workerId);
    const t1 = await deliver(h.sessionId);
    await touchLiveSession(db, h.sessionId);
    await pause();
    await finish(alarm.taskId);
    expectAt(await endOf(alarm), t1);
  });

  it('a second alarm, raised after an earlier delivery, ends at the first delivery after its own raise', async () => {
    const h = await holder();
    const first = await noProgressAlarm(h.workerId);
    const t1 = await deliver(h.sessionId);
    const second = await noProgressAlarm(h.workerId, new Date());
    await pause();
    const t2 = await deliver(h.sessionId);
    await touchLiveSession(db, h.sessionId);
    await pause();
    await finish(first.taskId);
    await finish(second.taskId);
    expectAt(await endOf(first), t1);
    expectAt(await endOf(second), t2);
  });
});
