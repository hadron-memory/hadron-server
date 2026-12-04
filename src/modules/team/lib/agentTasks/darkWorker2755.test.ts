/**
 * #2755 — the dark-worker alarm, OVERDUE trigger: one task-less alarm per worker per episode, who it is for, and
 * the exceptions (NO_SESSION and the pause-type PENDING reasons). The unacked-wake trigger is pinned in
 * darkWorkerWake2755.test.ts. Every timestamp is relative to a fixed `now` passed to the evaluator.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { GraphQLError } from 'graphql';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { mergeUsers } from '../../../../shared/test/mergeConsent.js';
import { evaluateDarkWorkers } from './darkWorker.js';
import { taskStallTick } from '../../../proj/jobs/taskStallEvaluator.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MIN = 60_000;
const NOW = new Date('2026-10-29T12:00:00.000Z');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MIN);

let org: { id: string; urn: string };
let app: { id: string };
let user: { id: string };
let agent: { id: string };
let teamChannel: { id: string };
const w: Record<string, { id: string }> = {};

/** No GitHub ID is needed here: the old randomized ID overlapped all three outsider IDs (#3118). */
const createBaseUser = (suffix: string) =>
  db.user.create({ data: { id: generateId(), githubUsername: `dark-${suffix}`, roles: ['READER'] } });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'dark-org', urn: `dark-${suffix}.com` } });
  user = await createBaseUser(suffix);
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  teamChannel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: app.id })).channel;
  // Ada leads; Liam reports to Ada; Tove and Sam report to nobody.
  w.Ada = await mkWorker('Ada', null);
  w.Liam = await mkWorker('Liam', w.Ada.id);
  w.Tove = await mkWorker('Tove', null);
});

const mkWorker = (name: string, reportsTo: string | null) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: user.id, reportsToWorkerId: reportsTo },
    select: { id: true },
  });
/** A live session started `minutesAgo` minutes before NOW and touched at NOW. */
const bind = (name: string, minutesAgo = 120) =>
  db.session.create({
    data: { id: generateId(), appId: app.id, userId: user.id, workerId: w[name].id, agentId: agent.id, type: 'DEVELOPER', startedAt: at(minutesAgo), updatedAt: NOW },
  });
const assign = (name: string, minutesAgo: number) =>
  db.agentTask.create({ data: { appId: app.id, title: 'T', ownerUserId: user.id, assigneeWorkerId: w[name].id, assignedAt: at(minutesAgo) } });
const checked = async (name: string, minutesAgo: number) => {
  const where = { workerId: w[name].id, channelId: teamChannel.id };
  const n = await db.channelReadState.updateMany({ where, data: { lastCheckedAt: at(minutesAgo) } });
  if (n.count === 0) await db.channelReadState.create({ data: { ...where, appId: app.id, lastSeenSeq: 0, lastCheckedAt: at(minutesAgo) } });
};
const alarms = (name: string) =>
  db.agentTeamEvent.findMany({ where: { subjectWorkerId: w[name].id, type: 'alarm.dark-worker' }, orderBy: { createdAt: 'asc' } });

/** Liam is OVERDUE: a task, a live session, last checked 40 minutes ago (limit: 2 × 10 + 5 = 25 minutes). */
async function liamOverdue() {
  await bind('Liam');
  await assign('Liam', 100);
  await checked('Liam', 40);
}

describe('#3118 the base fixture does not reserve an outsider GitHub identity', () => {
  it.each([98_999, 98_998, 98_997])('leaves githubId %i free even at its old collision draw', async (githubId) => {
    // The enclosing fixture is unrelated to this probe. Do not let its original random draw preoccupy the target.
    await db.user.update({ where: { id: user.id }, data: { githubId: null } });
    // Every value is a legal draw from the old 98100..99099 allocator, forced without stochastic retries.
    const random = vi.spyOn(Math, 'random').mockReturnValue((githubId - 98_100 + 0.25) / 1000);
    try {
      await createBaseUser(`collision-${githubId}`);
    } finally {
      random.mockRestore();
    }
    await expect(db.user.create({ data: {
      id: generateId(), githubId, githubUsername: `outsider-${githubId}`, roles: ['READER'],
    } })).resolves.toMatchObject({ githubId });
  });
});

describe('#2755 OVERDUE raises one task-less alarm per episode', () => {
  it('raises on the first pass that sees OVERDUE, with the reason and evidence, and a second pass inserts nothing', async () => {
    await liamOverdue();
    const raised = await evaluateDarkWorkers(db, NOW);
    expect(raised).toHaveLength(1);
    const [alarm] = await alarms('Liam');
    expect(alarm).toMatchObject({ taskId: null, severity: 'alarm', subjectWorkerId: w.Liam.id, appId: app.id });
    expect(alarm.payload).toMatchObject({ reason: 'overdue' });
    expect((alarm.payload as any).lastCheckedAt).toBe(at(40).toISOString());
    expect(await evaluateDarkWorkers(db, new Date(NOW.getTime() + 5 * MIN))).toEqual([]);
    expect(await alarms('Liam')).toHaveLength(1);
  });

  it('raises nothing for a worker that is OK (checked within the limit)', async () => {
    await bind('Liam');
    await assign('Liam', 100);
    await checked('Liam', 20);
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
  });

  it('opens one episode row, and the database admits only one open episode per worker', async () => {
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    const open = await db.darkWorkerEpisode.findMany({ where: { workerId: w.Liam.id, endedAt: null } });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ reason: 'overdue', appId: app.id });
    const second = await db.agentTeamEvent.create({ data: { appId: app.id, type: 'alarm.dark-worker', subjectWorkerId: w.Liam.id, severity: 'alarm', chain: [], payload: {} } });
    // A DISTINCT event: only the one-open-episode-per-worker index can refuse this insert.
    await expect(db.darkWorkerEpisode.create({ data: { appId: app.id, workerId: w.Liam.id, eventId: second.id, reason: 'wake-unacked', openedAt: NOW } })).rejects.toThrow();
    await db.darkWorkerEpisode.updateMany({ where: { workerId: w.Liam.id, endedAt: null }, data: { endedAt: NOW } });
    await expect(db.darkWorkerEpisode.create({ data: { appId: app.id, workerId: w.Liam.id, eventId: second.id, reason: 'wake-unacked', openedAt: NOW } })).resolves.toBeDefined();
  });

  it('ends the episode when it clears, and a later OVERDUE opens a NEW episode and alarm', async () => {
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    await checked('Liam', 0); // checks again: OK
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
    expect(await db.darkWorkerEpisode.count({ where: { workerId: w.Liam.id, endedAt: null } })).toBe(0);
    expect(await db.darkWorkerEpisode.count({ where: { workerId: w.Liam.id, endedAt: { not: null } } })).toBe(1);
    const later = new Date(NOW.getTime() + 60 * MIN);
    await db.session.updateMany({ where: { workerId: w.Liam.id }, data: { updatedAt: later } });
    expect(await evaluateDarkWorkers(db, later)).toHaveLength(1);
    expect(await alarms('Liam')).toHaveLength(2);
  });
});

describe('#2755 exceptions: no alarm, no time counted', () => {
  it('NO_SESSION raises none', async () => {
    await assign('Liam', 100);
    await checked('Liam', 40);
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
  });

  it('a team pause, the worker\'s own pause raise none', async () => {
    await liamOverdue();
    await db.workerWakeSettings.create({ data: { workerId: w.Liam.id, pausedUntil: new Date(NOW.getTime() + 60 * MIN) } });
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
    await db.workerWakeSettings.update({ where: { workerId: w.Liam.id }, data: { pausedUntil: null } });
    await db.app.update({ where: { id: app.id }, data: { teamPausedAt: at(10) } });
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
    expect(await alarms('Liam')).toHaveLength(0);
  });

  it('a worker with no task is never OVERDUE, so the OVERDUE trigger raises none', async () => {
    await bind('Tove');
    await checked('Tove', 600);
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
  });

  it('a retired worker, or a worker of an uninstalled App, raises none', async () => {
    await liamOverdue();
    await db.worker.update({ where: { id: w.Liam.id }, data: { retiredAt: at(1) } });
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
    await db.worker.update({ where: { id: w.Liam.id }, data: { retiredAt: null } });
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: at(1) } });
    expect(await evaluateDarkWorkers(db, NOW)).toEqual([]);
  });
});

describe('#2755 who is told: the reporting line, nearest first', () => {
  it('chains only the worker\'s reportsTo line and wakes the nearest at once (#3358)', async () => {
    await db.worker.update({ where: { id: w.Ada.id }, data: { reportsToWorkerId: w.Tove.id } });
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    const [alarm] = await alarms('Liam');
    const chain = alarm.chain as Array<{ workerId?: string; userId?: string; via?: string }>;
    expect(chain).toEqual([{ workerId: w.Ada.id }, { workerId: w.Tove.id }]);
    const rows = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: alarm.id }, orderBy: { chainIndex: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows[0].wokenAt).toEqual(NOW);
    expect(rows[1].wokenAt).toBeNull();
    // one window (the App's darkAlarmWindowSeconds, 1800 s) per step up the line
    expect(rows[1].dueAt.getTime() - NOW.getTime()).toBe(30 * MIN);
  });

  it('a worker that reports to nobody goes to whoever manages the App', async () => {
    await bind('Tove');
    await assign('Tove', 100);
    await checked('Tove', 40);
    await evaluateDarkWorkers(db, NOW);
    const [alarm] = await alarms('Tove');
    expect(alarm.chain).toEqual([{ userId: user.id, via: 'manager' }]);
  });
});

describe('#2755 the stall evaluator tick runs it', () => {
  it('taskStallTick raises the alarm and reports the count', async () => {
    const { taskStallTick } = await import('../../../proj/jobs/taskStallEvaluator.js');
    await liamOverdue();
    expect(await taskStallTick(db, NOW)).toMatchObject({ darkRaised: 1 });
    expect(await taskStallTick(db, NOW)).toMatchObject({ darkRaised: 0 });
  });
});

describe('#2755 escalation, acknowledgement and delivery', () => {
  const later = new Date(NOW.getTime() + 31 * MIN);
  /** Keep Liam live and silent at `later`, so he is still OVERDUE then. */
  const stillDark = () => db.session.updateMany({ where: { workerId: w.Liam.id }, data: { updatedAt: later } });
  async function twoOwners() {
    await db.worker.update({ where: { id: w.Ada.id }, data: { reportsToWorkerId: w.Tove.id } });
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    return (await alarms('Liam'))[0];
  }

  it('wakes the next owner up the line after a further window while the episode lasts', async () => {
    const { wakeDueOwners } = await import('../../../proj/lib/agentTasks/stall.js');
    const alarm = await twoOwners();
    await stillDark();
    expect(await wakeDueOwners(db, new Date(NOW.getTime() + 29 * MIN))).toBe(0);
    expect(await wakeDueOwners(db, later)).toBe(1);
    const rows = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: alarm.id }, orderBy: { chainIndex: 'asc' } });
    expect(rows.map((r) => r.wokenAt !== null)).toEqual([true, true]);
  });

  it('an acknowledged alarm wakes nobody further', async () => {
    const { wakeDueOwners } = await import('../../../proj/lib/agentTasks/stall.js');
    const alarm = await twoOwners();
    await db.agentTeamEvent.update({ where: { id: alarm.id }, data: { acknowledgedAt: NOW, acknowledgedByWorkerId: w.Ada.id } });
    await stillDark();
    expect(await wakeDueOwners(db, later)).toBe(0);
  });

  it('closes the unwoken rows, waking nobody, once the episode has ended', async () => {
    const { wakeDueOwners } = await import('../../../proj/lib/agentTasks/stall.js');
    const alarm = await twoOwners();
    await checked('Liam', -30); // checks at NOW + 30 min: OK again
    await stillDark();
    await evaluateDarkWorkers(db, later);
    expect(await db.darkWorkerEpisode.count({ where: { workerId: w.Liam.id, endedAt: { not: null } } })).toBe(1);
    expect(await wakeDueOwners(db, new Date(later.getTime() + 60 * MIN))).toBe(0);
    const rows = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: alarm.id }, orderBy: { chainIndex: 'asc' } });
    expect(rows[1].wokenAt).toBeNull();
    expect(rows[1].endedAt).not.toBeNull();
  });

  it('delivers the alarm to the woken owner as an ALARM wake naming the dark worker, while the episode is open', async () => {
    const { pendingTaskWakes } = await import('../../../proj/lib/agentTasks/taskWakes.js');
    const alarm = await twoOwners();
    const [wake] = (await pendingTaskWakes(db, [w.Ada.id], NOW)).get(w.Ada.id) ?? [];
    expect(wake).toMatchObject({ workerId: w.Ada.id, eventId: alarm.id, chainIndex: 0, event: 'ALARM', handle: 'DARK' });
    expect(wake.title).toContain('Liam');
    expect(wake.title).toContain('overdue');
    // the next owner is not woken yet
    expect((await pendingTaskWakes(db, [w.Tove.id], NOW)).get(w.Tove.id)).toBeUndefined();
    // acknowledging stops delivery
    await db.agentTeamEvent.update({ where: { id: alarm.id }, data: { acknowledgedAt: NOW, acknowledgedByWorkerId: w.Ada.id } });
    expect((await pendingTaskWakes(db, [w.Ada.id], NOW)).get(w.Ada.id)).toBeUndefined();
  });

  it('stops delivering once the episode has ended', async () => {
    const { pendingTaskWakes } = await import('../../../proj/lib/agentTasks/taskWakes.js');
    await twoOwners();
    await db.darkWorkerEpisode.updateMany({ data: { endedAt: later } });
    expect((await pendingTaskWakes(db, [w.Ada.id], NOW)).get(w.Ada.id)).toBeUndefined();
  });
});

describe('#2755 one platform post per episode in the team channel', () => {
  const posts = async () =>
    (await db.node.findMany({ where: { messageChannelId: teamChannel.id, nodeType: 'chat-message' }, orderBy: { seq: 'asc' } }))
      .filter((n) => (n.data as any)?.authorSystem === true);

  it('posts once, as the platform, naming the worker and the reason and nothing else', async () => {
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    const [post, ...rest] = await posts();
    expect(rest).toEqual([]);
    expect(post.content).toBe('Liam has gone dark (overdue).');
    expect((post.data as any).mentions ?? []).toEqual([]);
    // evidence stays on the alarm: no times, no ages
    expect(post.content).not.toMatch(/\d{2}:\d{2}|minute|second|checked/i);
    await evaluateDarkWorkers(db, new Date(NOW.getTime() + 5 * MIN));
    expect(await posts()).toHaveLength(1);
  });

  it('a later episode of the same worker posts again; an ended episode never posts late', async () => {
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    await checked('Liam', 0);
    await evaluateDarkWorkers(db, NOW);
    expect(await posts()).toHaveLength(1);
    const later = new Date(NOW.getTime() + 60 * MIN);
    await db.session.updateMany({ where: { workerId: w.Liam.id }, data: { updatedAt: later } });
    await evaluateDarkWorkers(db, later);
    expect(await posts()).toHaveLength(2);
  });

  it('retries a post that failed, on the next pass, without a second alarm', async () => {
    const chat = await import('../../../platform/api/graphql/schema/resolvers.teamChat.js');
    await liamOverdue();
    await db.channel.update({ where: { id: teamChannel.id }, data: { deletedAt: new Date() } });
    await evaluateDarkWorkers(db, NOW); // no live team chat: nothing posted, nothing claimed
    expect(await posts()).toHaveLength(0);
    expect(await alarms('Liam')).toHaveLength(1);
    await db.channel.update({ where: { id: teamChannel.id }, data: { deletedAt: null } });
    await evaluateDarkWorkers(db, new Date(NOW.getTime() + MIN));
    expect(await posts()).toHaveLength(1);
    expect(await alarms('Liam')).toHaveLength(1);
    expect(chat.postSystemNotice).toBeTypeOf('function');
  });
});

describe('#2755 the alarm reads show the reason; the evidence only to a reader of the worker\'s internals', () => {
  async function aliveAlarm() {
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    return (await alarms('Liam'))[0];
  }
  const { resolvers } = { resolvers: null as any };
  const fields = async () => (await import('../../../../composition/api/graphql/schema/resolvers.js')).resolvers as any;

  it('GraphQL payload: a participant sees reason and evidence; a caller who cannot read the internals sees the reason only', async () => {
    const alarm = await aliveAlarm();
    const outsider = await db.user.create({ data: { id: generateId(), githubId: 98_999, githubUsername: `out-${generateId()}`, roles: ['READER'] } });
    await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
    const F = await fields();
    const asUser = { db, userId: user.id, roles: ['READER'] } as any;
    const asOutsider = { db, userId: outsider.id, roles: ['READER'] } as any;
    const seen = await F.AgentTeamEvent.payload(alarm, {}, asUser);
    expect(seen).toMatchObject({ reason: 'overdue', lastCheckedAt: at(40).toISOString() });
    expect(seen).toHaveProperty('oldestWakeAgeSeconds');
    const hidden = await F.AgentTeamEvent.payload(alarm, {}, asOutsider);
    expect(hidden).toMatchObject({ reason: 'overdue' });
    expect(hidden).not.toHaveProperty('lastCheckedAt');
    expect(hidden).not.toHaveProperty('oldestWakeAgeSeconds');
  });

  it('every other event keeps its payload as written', async () => {
    const F = await fields();
    const outsider = await db.user.create({ data: { id: generateId(), githubId: 98_998, githubUsername: `out-${generateId()}`, roles: ['READER'] } });
    const e = { type: 'task.finished', appId: app.id, payload: { outcome: 'succeeded' } };
    expect(await F.AgentTeamEvent.payload(e, {}, { db, userId: outsider.id, roles: ['READER'] })).toEqual({ outcome: 'succeeded' });
  });

  it('the MCP event line carries the same masking', async () => {
    const alarm = await aliveAlarm();
    const { renderEvent } = await import('../../../proj/mcp/agentTaskTools.js');
    const outsider = await db.user.create({ data: { id: generateId(), githubId: 98_997, githubUsername: `out-${generateId()}`, roles: ['READER'] } });
    const line = await renderEvent(alarm as never, { db, userId: outsider.id, roles: ['READER'] } as any);
    expect(line).toContain('"reason":"overdue"');
    expect(line).not.toContain('lastCheckedAt');
    expect(line).not.toContain('oldestWakeAgeSeconds');
  });
});

describe('#2755 one worker failing does not stop the App\'s pass', () => {
  it('a raise that throws leaves the other worker\'s alarm and the episode ends to the same pass', async () => {
    await bind('Liam');
    await assign('Liam', 100);
    await checked('Liam', 40);
    await bind('Tove');
    await assign('Tove', 100);
    await checked('Tove', 40);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = db.$transaction.bind(db);
    let calls = 0;
    const tx = vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
      // #4273: the liveness read runs in its own (JIT-off) transaction, so "the first raise" is the first SERIALIZABLE one.
      const raising = (args[1] as { isolationLevel?: string } | undefined)?.isolationLevel === 'Serializable';
      if (raising && calls++ === 0) throw new Error('fence refused');
      return (real as (...a: unknown[]) => unknown)(...args);
    }) as never);
    try {
      const raised = await evaluateDarkWorkers(db, NOW);
      expect(raised).toHaveLength(1);
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('raising the alarm for worker'), expect.any(Error));
    } finally {
      tx.mockRestore();
      spy.mockRestore();
    }
    expect(await db.darkWorkerEpisode.count({ where: { endedAt: null } })).toBe(1);
  });
});

describe('#2755 a task-less alarm through the real acknowledge and merge paths', () => {
  it('a manager outside the reporting chain may acknowledge (episode_start is NULL, #3358)', async () => {
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    const [alarm] = await alarms('Liam');
    expect(alarm.episodeStart).toBeNull();
    expect(alarm.chain).toEqual([{ workerId: w.Ada.id }]);
    expect((alarm.chain as any[]).some((p) => p.userId === user.id)).toBe(false);
    const ctx: Context = { db, userId: user.id, roles: ['READER'] };
    const acked = await (resolvers.Mutation as any).acknowledgeAlarm({}, { eventId: alarm.id }, ctx);
    expect(acked).toMatchObject({ acknowledgedByUserId: user.id });
  });
});

describe('#2755 the real tick settles a recovered episode before it escalates', () => {
  it('a worker that checks again is not escalated to the next owner on the pass that ends its episode', async () => {
    await db.worker.update({ where: { id: w.Ada.id }, data: { reportsToWorkerId: w.Tove.id } });
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    const later = new Date(NOW.getTime() + 31 * MIN);
    await checked('Liam', -30); // checked at NOW + 30 minutes: OK again, and the next owner falls due at NOW + 30
    await taskStallTick(db, later);
    const [alarm] = await alarms('Liam');
    const rows = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: alarm.id }, orderBy: { chainIndex: 'asc' } });
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.slice(1).every((r) => r.wokenAt === null)).toBe(true);
    expect((await db.darkWorkerEpisode.findFirstOrThrow({ where: { workerId: w.Liam.id } })).endedAt).not.toBeNull();
  });
});

describe('#2755 a pass that derived "clear" cannot end an episode a concurrent pass opened', () => {
  it('reads the open episodes before it derives the conditions', async () => {
    await bind('Liam');
    await assign('Liam', 100);
    await checked('Liam', 5); // OK for pass A
    const order: string[] = [];
    const realOpen = db.darkWorkerEpisode.findMany.bind(db.darkWorkerEpisode);
    const realStates = db.workerWakeSettings.findMany.bind(db.workerWakeSettings);
    const s1 = vi.spyOn(db.darkWorkerEpisode, 'findMany').mockImplementation(((...a: unknown[]) => { order.push('open'); return (realOpen as (...x: unknown[]) => unknown)(...a); }) as never);
    const s2 = vi.spyOn(db.workerWakeSettings, 'findMany').mockImplementation(((...a: unknown[]) => { order.push('derive'); return (realStates as (...x: unknown[]) => unknown)(...a); }) as never);
    try {
      await evaluateDarkWorkers(db, NOW);
    } finally {
      s1.mockRestore();
      s2.mockRestore();
    }
    expect(order.indexOf('open')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('open')).toBeLessThan(order.indexOf('derive'));
  });
});


describe('#3358 fallback is only for an empty live same-App reporting line', () => {
  it.each(['retired', 'foreign', 'self-cycle'] as const)('%s line falls back to managers', async (kind) => {
    if (kind === 'retired') await db.worker.update({ where: { id: w.Ada.id }, data: { retiredAt: at(1) } });
    if (kind === 'foreign') {
      const foreign = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
      await db.worker.update({ where: { id: w.Ada.id }, data: { appId: foreign.id } });
    }
    if (kind === 'self-cycle') await db.worker.update({ where: { id: w.Liam.id }, data: { reportsToWorkerId: w.Liam.id } });
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    expect((await alarms('Liam'))[0].chain).toEqual([{ userId: user.id, via: 'manager' }]);
  });

  it('skips a retired nearer head but keeps a surviving live head, without managers', async () => {
    await db.worker.update({ where: { id: w.Ada.id }, data: { reportsToWorkerId: w.Tove.id, retiredAt: at(1) } });
    await liamOverdue(); await evaluateDarkWorkers(db, NOW);
    expect((await alarms('Liam'))[0].chain).toEqual([{ workerId: w.Tove.id }]);
  });

  it('ends a cycle without duplicates and without manager fallback when one live head survives', async () => {
    await db.worker.update({ where: { id: w.Ada.id }, data: { reportsToWorkerId: w.Liam.id } });
    await liamOverdue(); await evaluateDarkWorkers(db, NOW);
    expect((await alarms('Liam'))[0].chain).toEqual([{ workerId: w.Ada.id }]);
  });

  it('keeps an already raised alarm sealed when the reporting line later changes', async () => {
    await liamOverdue(); await evaluateDarkWorkers(db, NOW);
    const original = (await alarms('Liam'))[0];
    await db.worker.update({ where: { id: w.Liam.id }, data: { reportsToWorkerId: null } });
    await evaluateDarkWorkers(db, NOW);
    expect((await alarms('Liam'))[0].chain).toEqual(original.chain);
    expect(await alarms('Liam')).toHaveLength(1);
  });

  it('keeps the sealed line after every head retires, while a manager may still acknowledge', async () => {
    await db.worker.update({ where: { id: w.Ada.id }, data: { reportsToWorkerId: w.Tove.id } });
    await liamOverdue();
    await evaluateDarkWorkers(db, NOW);
    const original = (await alarms('Liam'))[0];
    expect(original.chain).toEqual([{ workerId: w.Ada.id }, { workerId: w.Tove.id }]);
    await db.worker.updateMany({ where: { id: { in: [w.Ada.id, w.Tove.id] } }, data: { retiredAt: at(1) } });
    await evaluateDarkWorkers(db, NOW);
    const [sealed] = await alarms('Liam');
    expect(sealed.chain).toEqual(original.chain);
    expect(await alarms('Liam')).toHaveLength(1);
    const schedules = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: sealed.id }, orderBy: { chainIndex: 'asc' } });
    expect(schedules.map((row) => row.chainIndex)).toEqual([0, 1]);
    const acked = await (resolvers.Mutation as any).acknowledgeAlarm({}, { eventId: sealed.id }, { db, userId: user.id, roles: ['READER'] });
    expect(acked).toMatchObject({ acknowledgedByUserId: user.id });
  });

  it('a manager sealed in the no-line fallback still prevents a user merge until acknowledgement', async () => {
    await db.worker.update({ where: { id: w.Liam.id }, data: { reportsToWorkerId: null } });
    await liamOverdue(); await evaluateDarkWorkers(db, NOW);
    const alarm = (await alarms('Liam'))[0];
    expect(alarm.chain).toEqual([{ userId: user.id, via: 'manager' }]);
    const other = await db.user.create({ data: { id: generateId(), handle: `other-${generateId()}`, roles: ['READER'] } });
    const admin = await db.user.create({ data: { id: generateId(), handle: `admin-${generateId()}`, roles: ['ADMIN'] } });
    await expect(mergeUsers(db, { sourceUserId: other.id, targetUserId: user.id, actorUserId: admin.id })).rejects.toSatisfy(
      (e) => e instanceof GraphQLError && e.extensions?.code === 'MERGE_USER_IN_OPEN_ALARMS' && e.extensions?.alarmCount === 1,
    );
    await (resolvers.Mutation as any).acknowledgeAlarm({}, { eventId: alarm.id }, { db, userId: user.id, roles: ['READER'] });
    await expect(mergeUsers(db, { sourceUserId: other.id, targetUserId: user.id, actorUserId: admin.id })).resolves.toBeDefined();
  });
});
