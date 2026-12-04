/**
 * #5794 — an alarm kind as a ticker reason, DELIVERY half (the writes are in
 * resolvers.alarmTickerReasons5794.test.ts). A ticker whose reasons hold `alarm:<event-type>` wakes each worker
 * subscribed to it ONCE per raised alarm of that type, at a tick, under the usual pause, floor and daily budget, for a
 * caller who may read the App's events (cor:agt:050:21). Subscribing adds no read and no acknowledgement authority.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from './dueWakes.js';
import { evaluateStalls } from '../../../proj/lib/agentTasks/stall.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let manager: { id: string };
let holder: { id: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: { id: string };
let liam: { id: string; name: string };
let rook: { id: string; name: string };

const mkUser = (n: number) =>
  db.user.create({
    data: { id: generateId(), githubId: 5_794_000 + n * 1000 + Math.floor(Math.random() * 1000), githubUsername: `at-${n}-${generateId().slice(-8)}`, roles: ['READER'] },
    select: { id: true },
  });
const mkWorker = (name: string, extra: Record<string, unknown> = {}) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder.id, heldAt: new Date(), ...extra },
    select: { id: true, name: true },
  });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'at-org', urn: `at-org-${suffix}.com` } });
  [manager, holder] = [await mkUser(1), await mkUser(2)];
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  liam = await mkWorker('Liam');
  rook = await mkWorker('Rook');
});

const dueFor = (now = new Date(), c: Context = ctx(manager.id)) =>
  computeDueWakes({ ctx: c, app, reader: { manager: true, userId: c.userId ?? null }, requester: { userId: c.userId! }, now });
const reasonsOf = (page: Awaited<ReturnType<typeof dueFor>>, workerId: string) =>
  (page.wakes.find((w) => w.workerId === workerId)?.wake.reasons ?? []) as Array<{ kind: string; eventId?: string; event?: string; taskId?: string; chainIndex?: number }>;
const alarmReasonsOf = (page: Awaited<ReturnType<typeof dueFor>>, workerId: string) => reasonsOf(page, workerId).filter((r) => r.kind === 'TASK' && r.event === 'ALARM');

/** A ticker whose only reasons are the given ones, past its first tick, with Liam subscribed from `since`. */
async function subscribed(reasons: string[], opts: { worker?: { id: string }; since?: Date; enabled?: boolean; anchorAt?: Date } = {}) {
  const ticker = await db.ticker.create({
    data: {
      id: generateId(), tickCode: 'tick.fixture', appId: app.id, ownerUserId: manager.id, name: `Alarms ${generateId().slice(-4)}`, slug: `alarms-${generateId().slice(-5)}`,
      cadenceSeconds: 600, anchorAt: opts.anchorAt ?? new Date(Date.now() - 3600_000), reasons, enabled: opts.enabled ?? true,
    },
  });
  await db.tickerSubscription.create({ data: { id: generateId(), tickerId: ticker.id, workerId: (opts.worker ?? liam).id, createdBy: manager.id, ...(opts.since ? { createdAt: opts.since } : {}) } });
  return ticker;
}
/** A task-less post-limit alarm about Rook, raised now (its chain is empty, so nobody is woken by the chain). */
async function postLimitAlarm(over: Record<string, unknown> = {}) {
  return db.agentTeamEvent.create({
    data: { appId: app.id, type: 'alarm.post-limit', severity: 'alarm', subjectWorkerId: rook.id, chain: [], payload: { limit: '10/min' }, ...over },
    select: { id: true },
  });
}
/** Rook's not-started stall on a task Liam owns, as the evaluator writes it (chain: Liam, who owns the task). */
async function stalledAlarm(owner: { id: string }, assignee: { id: string }) {
  const t = await db.agentTask.create({
    data: { appId: app.id, title: 'Review #42', ownerWorkerId: owner.id, assigneeWorkerId: assignee.id, assignedAt: new Date(Date.now() - 30 * MIN), createdAt: new Date(Date.now() - 30 * MIN) },
    select: { id: true },
  });
  const [eventId] = await evaluateStalls(db, new Date());
  return { taskId: t.id, eventId: eventId! };
}
const ack = (proof: string, c: Context = ctx(manager.id)) => M.acknowledgeWakes({}, { proofs: [proof] }, c);

describe('a matching alarm kind wakes a subscribed worker', () => {
  it('delivers an alarm through a role-Agent ticker subscription without a worker row', async () => {
    const ticker = await subscribed(['alarm:alarm.post-limit']);
    await db.tickerSubscription.deleteMany({ where: { tickerId: ticker.id } });
    await db.agentTickerSubscription.create({ data: { agentId: agent.id, name: ticker.name, normalizedName: ticker.name.toLowerCase(), createdAt: new Date(Date.now() - 60_000) } });
    const alarm = await postLimitAlarm();
    expect(alarmReasonsOf(await dueFor(), liam.id).map((r) => r.eventId)).toContain(alarm.id);
  });

  it('applies the latest derived start and keeps an earlier worker subscription', async () => {
    const now = Date.now();
    const ticker = await subscribed(['alarm:alarm.post-limit'], { since: new Date(now - 60 * MIN) });
    await db.worker.update({ where: { id: liam.id }, data: { createdAt: new Date(now - 50 * MIN) } });
    await db.appAgent.update({ where: { appId_agentId: { appId: app.id, agentId: agent.id } }, data: { createdAt: new Date(now - 40 * MIN) } });
    await db.agentTickerSubscription.create({ data: { agentId: agent.id, name: ticker.name, normalizedName: ticker.name.toLowerCase(), createdAt: new Date(now - 20 * MIN) } });
    const before = await postLimitAlarm({ createdAt: new Date(now - 30 * MIN) });
    const after = await postLimitAlarm({ createdAt: new Date(now - 10 * MIN) });
    // The independently subscribed worker has the earlier start; removing that row leaves only the later Agent path.
    expect(alarmReasonsOf(await dueFor(), liam.id).map(r => r.eventId)).toEqual(expect.arrayContaining([before.id, after.id]));
    await db.tickerSubscription.deleteMany({ where: { tickerId: ticker.id, workerId: liam.id } });
    const ids = alarmReasonsOf(await dueFor(), liam.id).map(r => r.eventId);
    expect(ids).not.toContain(before.id);
    expect(ids).toContain(after.id);
  });

  it.each(['installation', 'worker'] as const)('uses the %s time when it is the latest derived start', async latest => {
    const now = Date.now();
    const ticker = await subscribed(['alarm:alarm.post-limit']);
    await db.tickerSubscription.deleteMany({ where: { tickerId: ticker.id } });
    await db.worker.update({ where: { id: liam.id }, data: { createdAt: new Date(now - (latest === 'worker' ? 10 : 50) * MIN) } });
    await db.appAgent.update({ where: { appId_agentId: { appId: app.id, agentId: agent.id } }, data: { createdAt: new Date(now - (latest === 'installation' ? 10 : 40) * MIN) } });
    await db.agentTickerSubscription.create({ data: { agentId: agent.id, name: ticker.name, normalizedName: ticker.name.toLowerCase(), createdAt: new Date(now - 30 * MIN) } });
    const before = await postLimitAlarm({ createdAt: new Date(now - 20 * MIN) });
    const after = await postLimitAlarm({ createdAt: new Date(now - 5 * MIN) });
    const ids = alarmReasonsOf(await dueFor(), liam.id).map(r => r.eventId);
    expect(ids).not.toContain(before.id);
    expect(ids).toContain(after.id);
  });

  it('uses the earlier Agent start when a later direct subscription names the same ticker', async () => {
    const now = Date.now();
    const ticker = await subscribed(['alarm:alarm.post-limit'], { since: new Date(now - 10 * MIN) });
    await db.worker.update({ where: { id: liam.id }, data: { createdAt: new Date(now - 60 * MIN) } });
    await db.appAgent.update({ where: { appId_agentId: { appId: app.id, agentId: agent.id } }, data: { createdAt: new Date(now - 50 * MIN) } });
    await db.agentTickerSubscription.create({ data: { agentId: agent.id, name: ticker.name, normalizedName: ticker.name.toLowerCase(), createdAt: new Date(now - 40 * MIN) } });
    const alarm = await postLimitAlarm({ createdAt: new Date(now - 20 * MIN) });
    expect(alarmReasonsOf(await dueFor(), liam.id).map(r => r.eventId)).toContain(alarm.id);
  });

  it('keeps the earlier parent start when the child redeclares the same ticker', async () => {
    const now = Date.now();
    const ticker = await subscribed(['alarm:alarm.post-limit']);
    await db.tickerSubscription.deleteMany({ where: { tickerId: ticker.id } });
    const parent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Parent', urn: `${org.urn}:parent` } });
    await db.agent.update({ where: { id: agent.id }, data: { extendsAgentId: parent.id } });
    await db.worker.update({ where: { id: liam.id }, data: { createdAt: new Date(now - 60 * MIN) } });
    await db.appAgent.update({ where: { appId_agentId: { appId: app.id, agentId: agent.id } }, data: { createdAt: new Date(now - 50 * MIN) } });
    await db.agentTickerSubscription.createMany({ data: [
      { agentId: parent.id, name: ticker.name, normalizedName: ticker.name.toLowerCase(), createdAt: new Date(now - 40 * MIN) },
      { agentId: agent.id, name: ticker.name, normalizedName: ticker.name.toLowerCase(), createdAt: new Date(now - 10 * MIN) },
    ] });
    const alarm = await postLimitAlarm({ createdAt: new Date(now - 20 * MIN) });
    expect(alarmReasonsOf(await dueFor(), liam.id).map(r => r.eventId)).toContain(alarm.id);
  });
  it('a task-less alarm.post-limit wakes the subscriber of alarm:alarm.post-limit with an ALARM reason naming the alarm', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    const alarm = await postLimitAlarm();
    const page = await dueFor();
    expect(page.wakes.map((w) => w.workerId)).toEqual([liam.id]);
    expect(alarmReasonsOf(page, liam.id)).toEqual([
      expect.objectContaining({ kind: 'TASK', event: 'ALARM', eventId: alarm.id, taskId: alarm.id, handle: 'LIMIT' }),
    ]);
  });

  it('a task alarm (stall.not-started) wakes a subscriber who is NOT in its chain', async () => {
    await subscribed(['alarm:stall.not-started'], { since: new Date(Date.now() - 60 * MIN) });
    const { taskId, eventId } = await stalledAlarm(rook, rook); // chain: Rook; Liam only subscribes
    const page = await dueFor();
    expect(alarmReasonsOf(page, liam.id)).toEqual([expect.objectContaining({ eventId, taskId, event: 'ALARM', title: 'Review #42' })]);
  });

  it('the lead-cadence alarm is subscribable (the case the decision names)', async () => {
    await subscribed(['alarm:alarm.lead-cadence']);
    const alarm = await postLimitAlarm({ type: 'alarm.lead-cadence' });
    const ep = await db.leadCadenceEpisode.create({ data: { appId: app.id, workerId: rook.id, eventId: alarm.id, openedAt: new Date() } });
    expect(ep.id).toBeTruthy();
    expect(alarmReasonsOf(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([alarm.id]);
  });

  it('a subscriber who is also in the alarm\'s chain gets ONE reason for the alarm, not two', async () => {
    await subscribed(['alarm:stall.not-started'], { since: new Date(Date.now() - 60 * MIN) });
    const { eventId } = await stalledAlarm(liam, rook); // chain: Liam (owner) first
    const mine = alarmReasonsOf(await dueFor(), liam.id).filter((r) => r.eventId === eventId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.chainIndex).toBe(0); // the chain's own wake, unchanged
  });
});

describe('a subscriber who is later reached by the alarm\'s own chain (Betty BLIND P2-2 on #5836)', () => {
  it('is not woken a second time when the chain escalates to them after the subscriber wake was delivered', async () => {
    await subscribed(['alarm:alarm.post-limit'], { since: new Date(Date.now() - 60 * MIN) });
    const ev = await postLimitAlarm({ chain: [{ workerId: rook.id }, { workerId: liam.id }] });
    await db.agentTeamAlarmSchedule.createMany({ data: [
      { eventId: ev.id, chainIndex: 0, dueAt: new Date(Date.now() - 30 * MIN), wokenAt: new Date(Date.now() - 29 * MIN) },
      { eventId: ev.id, chainIndex: 1, dueAt: new Date(Date.now() + 5 * MIN) },
    ] });
    const first = await dueFor();
    expect(alarmReasonsOf(first, liam.id).map((r) => r.eventId)).toEqual([ev.id]); // the subscriber wake
    await ack(first.wakes.find((w) => w.workerId === liam.id)!.proof);
    // The chain reaches Liam's own position.
    await db.agentTeamAlarmSchedule.update({ where: { eventId_chainIndex: { eventId: ev.id, chainIndex: 1 } }, data: { dueAt: new Date(Date.now() - 1000), wokenAt: new Date() } });
    expect(alarmReasonsOf(await dueFor(), liam.id).filter((r) => r.eventId === ev.id)).toEqual([]);
  });
});

describe('a kind added to an existing subscription (Proposed: Vera, for Holger to confirm)', () => {
  it('wakes the subscriber for open alarms of that kind raised since the subscription began, once', async () => {
    const t = await subscribed(['alarm:alarm.start-failing'], { since: new Date(Date.now() - 60 * MIN) });
    const early = await postLimitAlarm({ createdAt: new Date(Date.now() - 20 * MIN) });
    expect(alarmReasonsOf(await dueFor(), liam.id)).toEqual([]);
    await db.ticker.update({ where: { id: t.id }, data: { reasons: ['alarm:alarm.start-failing', 'alarm:alarm.post-limit'] } });
    expect(alarmReasonsOf(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([early.id]);
  });
});

describe('alarm.relaunch-stuck (added to main by #5704): delivered while its episode is open, never after it ended', () => {
  const stuck = async (endedAt: Date | null) => {
    const ev = await postLimitAlarm({ type: 'alarm.relaunch-stuck', payload: { repair: 'RELAUNCH_FAILED' } });
    await db.relaunchStuckEpisode.create({ data: { appId: app.id, workerId: rook.id, eventId: ev.id, repair: 'RELAUNCH_FAILED', openedAt: new Date(Date.now() - 90 * MIN), endedAt } });
    return ev;
  };
  it('wakes the subscriber of alarm:alarm.relaunch-stuck while the episode is open', async () => {
    await subscribed(['alarm:alarm.relaunch-stuck'], { since: new Date(Date.now() - 60 * MIN) });
    const ev = await stuck(null);
    expect(alarmReasonsOf(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });
  it('does not wake once the episode has ended, though the alarm is unacknowledged (the chain rule)', async () => {
    await subscribed(['alarm:alarm.relaunch-stuck'], { since: new Date(Date.now() - 60 * MIN) });
    await stuck(new Date());
    expect(alarmReasonsOf(await dueFor(), liam.id)).toEqual([]);
  });
});

describe('alarm.host-delivery (added to main by #5735): delivered while its episode is open, never after it ended', () => {
  const hostAlarm = async (endedAt: Date | null) => {
    const ev = await db.agentTeamEvent.create({
      data: { appId: app.id, type: 'alarm.host-delivery', severity: 'alarm', chain: [], payload: {} }, select: { id: true },
    });
    await db.hostDeliveryEpisode.create({ data: { appId: app.id, hostId: generateId(), eventId: ev.id, openedAt: new Date(Date.now() - 90 * MIN), endedAt } });
    return ev;
  };
  it('wakes the subscriber of alarm:alarm.host-delivery while the episode is open', async () => {
    await subscribed(['alarm:alarm.host-delivery'], { since: new Date(Date.now() - 60 * MIN) });
    const ev = await hostAlarm(null);
    expect(alarmReasonsOf(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });
  it('does not wake once the episode has ended, though the alarm is unacknowledged', async () => {
    await subscribed(['alarm:alarm.host-delivery'], { since: new Date(Date.now() - 60 * MIN) });
    await hostAlarm(new Date());
    expect(alarmReasonsOf(await dueFor(), liam.id)).toEqual([]);
  });
});

describe('what does NOT wake', () => {
  it('a ticker subscribed to a different alarm kind', async () => {
    await subscribed(['alarm:stall.no-progress']);
    await postLimitAlarm();
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('a worker with no subscription, and a ticker that is disabled', async () => {
    await subscribed(['alarm:alarm.post-limit'], { worker: rook, enabled: false });
    await postLimitAlarm();
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('a ticker whose reasons are only the existing three never wakes for an alarm', async () => {
    await subscribed(['read-team-channel']);
    await postLimitAlarm();
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('an alarm raised BEFORE the subscription began never wakes (the start is the subscription\'s: a kind added later to an existing subscription also covers open alarms raised since it began; Proposed)', async () => {
    const early = new Date(Date.now() - 20 * MIN);
    await postLimitAlarm({ createdAt: early });
    await subscribed(['alarm:alarm.post-limit'], { since: new Date(Date.now() - 5 * MIN) });
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('an alarm of another App never reaches a subscriber here', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    await db.agentTeamEvent.create({ data: { appId: other.id, type: 'alarm.post-limit', severity: 'alarm', chain: [], payload: {} } });
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('an acknowledged alarm', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    const alarm = await postLimitAlarm();
    await db.agentTeamEvent.update({ where: { id: alarm.id }, data: { acknowledgedAt: new Date(), acknowledgedByUserId: manager.id } });
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('team.dark and the legacy cadence spelling, even if a stored ticker somehow names them', async () => {
    await subscribed(['alarm:team.dark', 'alarm:alarm.coordinator-cadence']);
    await postLimitAlarm({ type: 'team.dark' });
    const legacy = await postLimitAlarm({ type: 'alarm.coordinator-cadence' });
    await db.leadCadenceEpisode.create({ data: { appId: app.id, workerId: rook.id, eventId: legacy.id, openedAt: new Date() } });
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('a ticker that has not ticked yet (its anchor is in the future): the wake is delivered at a tick', async () => {
    await subscribed(['alarm:alarm.post-limit'], { anchorAt: new Date(Date.now() + 3600_000) });
    await postLimitAlarm();
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('a held worker whose holder is no longer an App participant (revoked): the alarm is not the holder\'s to see', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    await postLimitAlarm();
    await db.appMember.deleteMany({ where: { appId: app.id, userId: holder.id } });
    expect((await dueFor()).wakes).toEqual([]);
  });

  it('a caller who may not read the App\'s events gets no alarm reason', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    await postLimitAlarm();
    const outsider = await mkUser(3);
    expect((await dueFor(new Date(), ctx(outsider.id))).wakes).toEqual([]);
  });
});

describe('a preview made for a caller who may not read the App\'s events (Rook SEC10 P3-1 on #5836)', () => {
  it('carries no alarm reason: the pre-filter is the only gate before the issue transaction', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    await postLimitAlarm();
    const outsider = await mkUser(3);
    const c = ctx(outsider.id);
    const page = await computeDueWakes({ ctx: c, app, reader: { manager: true, userId: c.userId ?? null }, requester: { userId: c.userId! }, now: new Date(), preview: true, callerBounded: true });
    expect(page.wakes).toEqual([]);
  });
});

describe('the scan window cannot be kept full by alarms that are never delivered (Rook SEC10 P2-1 on #5836)', () => {
  it('500 older alarms of a kind the subscription began too late for do not starve a newer alarm of another kind', async () => {
    // Two subscriptions on one worker: post-limit since 50 min ago, start-failing since 5 min ago.
    await subscribed(['alarm:alarm.post-limit'], { since: new Date(Date.now() - 50 * MIN) });
    await subscribed(['alarm:alarm.start-failing'], { since: new Date(Date.now() - 5 * MIN) });
    // 500 start-failing alarms raised 30 min ago: the earliest `since` admits them, their own subscription does not.
    const old = new Date(Date.now() - 30 * MIN);
    await db.agentTeamEvent.createMany({
      data: Array.from({ length: 500 }, () => ({ id: generateId(), appId: app.id, type: 'alarm.start-failing', severity: 'alarm', subjectWorkerId: rook.id, chain: [], payload: {}, createdAt: old })),
    });
    const fresh = await postLimitAlarm({ createdAt: new Date(Date.now() - 2 * MIN) });
    const reasons = alarmReasonsOf(await dueFor(), liam.id);
    expect(reasons.map((r) => r.eventId)).toEqual([fresh.id]);
  });

  it('alarms whose episode is no longer current are paged past, not kept in the window', async () => {
    await subscribed(['alarm:stall.not-started'], { since: new Date(Date.now() - 60 * MIN) });
    // The live alarm first (the evaluator would otherwise close stale episodes of any task it sees), then 500 older stall
    // alarms of an episode their task has moved past, written straight to the table: SQL admits all of them, the
    // episode-currency check drops them, and they sort BEFORE the live one, so it sits on the second page.
    const { eventId } = await stalledAlarm(rook, rook); // Liam is NOT in its chain: only the subscription reaches him
    const old = new Date(Date.now() - 40 * MIN);
    const moved = await db.agentTask.create({ data: { appId: app.id, title: 'Reassigned', ownerWorkerId: rook.id, assigneeWorkerId: rook.id, assignedAt: new Date(Date.now() - 10 * MIN), createdAt: old }, select: { id: true } });
    await db.agentTeamEvent.createMany({
      data: Array.from({ length: 500 }, (_, i) => ({ id: generateId(), appId: app.id, taskId: moved.id, type: 'stall.not-started', severity: 'alarm', subjectWorkerId: rook.id, chain: [], payload: {}, createdAt: old, episodeStart: new Date(old.getTime() - i * 1000) })),
    });
    const reasons = alarmReasonsOf(await dueFor(), liam.id);
    expect(reasons.map((r) => r.eventId)).toEqual([eventId]);
  });
});

describe('once per raised alarm per worker, under the usual controls', () => {
  it('after the wake is acknowledged the same alarm does not hold again, at any later tick; the next alarm does', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    const first = await postLimitAlarm();
    const page = await dueFor();
    expect(alarmReasonsOf(page, liam.id).map((r) => r.eventId)).toEqual([first.id]);
    expect(await ack(page.wakes[0]!.proof)).toEqual({ acknowledged: 1, unchanged: 0 });
    const later = new Date(Date.now() + 30 * MIN);
    expect((await dueFor(later)).wakes).toEqual([]);
    const second = await postLimitAlarm({ createdAt: new Date(later.getTime() - 1000) });
    expect(alarmReasonsOf(await dueFor(new Date(later.getTime() + 3 * MIN)), liam.id).map((r) => r.eventId)).toEqual([second.id]);
  });

  it('delivery never acknowledges the alarm, and a subscription gives no right to (the alarm stays open)', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    const alarm = await postLimitAlarm();
    await ack((await dueFor()).wakes[0]!.proof);
    const row = await db.agentTeamEvent.findUniqueOrThrow({ where: { id: alarm.id } });
    expect(row.acknowledgedAt).toBeNull();
  });

  it('a paused worker is not woken; a spent daily budget withholds the wake and it stays due', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    await postLimitAlarm();
    await db.workerWakeSettings.create({ data: { workerId: liam.id, mentions: 'IMMEDIATE', pausedUntil: new Date(Date.now() + 3600_000) } });
    expect((await dueFor()).wakes).toEqual([]);
    await db.workerWakeSettings.deleteMany();
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 0 } });
    const page = await dueFor();
    expect(page.status).toBe('WAKE_BUDGET_EXHAUSTED');
    expect(page.wakes).toEqual([]);
  });

  it('the floor holds: a second alarm inside the floor waits for it', async () => {
    await subscribed(['alarm:alarm.post-limit']);
    await postLimitAlarm();
    await ack((await dueFor()).wakes[0]!.proof);
    await postLimitAlarm();
    expect((await dueFor()).wakes).toEqual([]);
  });
});
