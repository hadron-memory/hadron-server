/**
 * #5663 (cor:agt:050:20, :13, :12; cor:dmo:080:02) — a team-chat delivery that is a task holder's first activity after a
 * stall alarm ends the alarm's episode AT THAT DELIVERY, and keeps saying so afterwards.
 *
 * Since #5606 a delivery records no `read` usage event, only the session heartbeat, a latest-value column. The recorded
 * episode end (`endedAlarmEpisodeInstants`) takes the holder's FIRST activity, so a later heartbeat moved it, and a
 * session that was later auto-expired (whose heartbeat is not counted) left no instant at all.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { workerSlugBase } from '../../../lib/workerSlug.js';
import { endedAlarmEpisodeInstants, alarmEpisodeKey } from '../../../../proj/lib/agentTasks/stall.js';
import { touchLiveSession } from '../../../lib/sessionActivity.js';
import { markFirstActivityAfterAlarm } from '../../../../proj/lib/agentTasks/activityMarks.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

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
  return raise(await startedTask(workerId), 'stall.no-progress', ago(3), raisedAt);
}

async function startedTask(workerId: string): Promise<string> {
  return (await db.agentTask.create({
    data: { appId, title: 'T', ownerWorkerId: leadId, assigneeWorkerId: workerId, assignedAt: ago(3), startedAt: ago(3), status: 'started', closeSessionWhenDone: false },
  })).id;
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

const marks = () => db.sessionActivityMark.findMany({ orderBy: { deliveredAt: 'asc' } });
const mark = (sessionId: string, deliveredAt: Date) => db.sessionActivityMark.create({ data: { sessionId, deliveredAt } });

describe('#5663: a mark is kept only when an alarm needs it', () => {
  it('one alarm, many deliveries: one mark, the first; the heartbeat still advances and no read event is recorded', async () => {
    const h = await holder();
    await noProgressAlarm(h.workerId);
    const t1 = await deliver(h.sessionId);
    const before = (await db.session.findUniqueOrThrow({ where: { id: h.sessionId } })).updatedAt!;
    await deliver(h.sessionId);
    await deliver(h.sessionId);
    const rows = await marks();
    expect(rows.map((r) => r.sessionId)).toEqual([h.sessionId]);
    expectAt(rows[0]!.deliveredAt.getTime(), t1);
    expect((await db.session.findUniqueOrThrow({ where: { id: h.sessionId } })).updatedAt!.getTime()).toBeGreaterThan(before.getTime());
    expect(await db.usageEvent.count({ where: { type: 'read' } })).toBe(0);
  });

  it('a second session of the same worker adds none once the alarm is answered', async () => {
    const h = await holder();
    await noProgressAlarm(h.workerId);
    await deliver(h.sessionId);
    const other = generateId();
    await db.session.create({ data: { id: other, appId, userId: member.id, agentId, workerId: h.workerId, startedAt: ago(5), updatedAt: ago(2) } });
    await deliver(other);
    expect((await marks()).map((r) => r.sessionId)).toEqual([h.sessionId]);
  });

  it('a mark on a soft-deleted session, which the episode read ignores, answers nothing', async () => {
    const h = await holder();
    await noProgressAlarm(h.workerId);
    await deliver(h.sessionId);
    await db.session.update({ where: { id: h.sessionId }, data: { deletedAt: new Date() } });
    const other = generateId();
    await db.session.create({ data: { id: other, appId, userId: member.id, agentId, workerId: h.workerId, startedAt: ago(5), updatedAt: ago(2) } });
    await deliver(other);
    expect((await marks()).map((r) => r.sessionId).sort()).toEqual([h.sessionId, other].sort());
  });

  it.each([
    ['no alarm at all', async (_w: string) => {}],
    ['an alarm on a task another worker holds', async (_w: string) => { await noProgressAlarm(leadId); }],
    ['an alarm on a finished task', async (w: string) => { await finish((await noProgressAlarm(w)).taskId); }],
    ['an alarm of a rule that activity does not end', async (w: string) => {
      await raise(await startedTask(w), 'stall.finish-by', ago(3), ago(1));
    }],
    ['an alarm raised after the delivery instant', async (w: string) => { await noProgressAlarm(w, new Date(Date.now() + HOUR)); }],
    ["an alarm event of another App naming the holder's task (#4202)", async (w: string) => {
      const taskId = await startedTask(w);
      const { organizationId } = await db.app.findUniqueOrThrow({ where: { id: appId } });
      const foreign = await db.app.create({ data: { id: generateId(), organizationId, name: 'Other', urn: `other-${generateId()}.com:app` } });
      await db.agentTeamEvent.create({ data: { appId: foreign.id, taskId, type: 'stall.no-progress', severity: 'alarm', episodeStart: ago(3), createdAt: ago(1), chain: [] } });
    }],
  ])('%s: no mark', async (_label, setup) => {
    const h = await holder();
    await setup(h.workerId);
    await deliver(h.sessionId);
    expect(await marks()).toEqual([]);
  });

  it('a count-only read delivers nothing and marks nothing', async () => {
    const h = await holder();
    await noProgressAlarm(h.workerId);
    await deliver(h.sessionId, { limit: 0 });
    expect(await marks()).toEqual([]);
  });

  it('a session that is not the reader\'s marks nothing', async () => {
    const h = await holder();
    await noProgressAlarm(h.workerId);
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 56_633, githubUsername: `ae-x-${generateId()}`, roles: ['READER'] } });
    await db.session.update({ where: { id: h.sessionId }, data: { userId: stranger.id } });
    await deliver(h.sessionId);
    expect(await marks()).toEqual([]);
  });

  it('touchLiveSession answers null when it writes nothing', async () => {
    const h = await holder();
    expect(await touchLiveSession(db, h.sessionId)).toBeInstanceOf(Date);
    await db.session.update({ where: { id: h.sessionId }, data: { endedAt: new Date() } });
    expect(await touchLiveSession(db, h.sessionId)).toBeNull();
  });

  it('a failed mark never fails the read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { $executeRaw: () => Promise.reject(new Error('boom')) } as never;
    await expect(markFirstActivityAfterAlarm(broken, 'x', new Date())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('#5663: the episode read counts a mark only inside the holding window', () => {
  it('a mark after the holder gave the task up does not end it earlier or later', async () => {
    const h = await holder();
    const alarm = await noProgressAlarm(h.workerId);
    const exit = ago(0.5);
    await db.agentTeamEvent.create({
      data: { appId, taskId: alarm.taskId, type: 'task.reassigned', createdAt: exit, payload: { from: { workerId: h.workerId }, to: { workerId: leadId } } },
    });
    await db.agentTask.update({ where: { id: alarm.taskId }, data: { assigneeWorkerId: leadId, assignedAt: exit } });
    await finish(alarm.taskId);
    await mark(h.sessionId, ago(0.25));
    expect(await endOf(alarm)).toBe(exit.getTime());
  });

  it('a mark after its session ended, and a mark before the raise, are not activity', async () => {
    const h = await holder();
    const alarm = await noProgressAlarm(h.workerId);
    await db.session.update({ where: { id: h.sessionId }, data: { endedAt: ago(0.75), autoExpiredAt: ago(0.75) } });
    await mark(h.sessionId, ago(2));
    await mark(h.sessionId, ago(0.5));
    await finish(alarm.taskId);
    const finishedAt = (await db.agentTask.findUniqueOrThrow({ where: { id: alarm.taskId } })).finishedAt!;
    expect(await endOf(alarm)).toBe(finishedAt.getTime());
  });
});
