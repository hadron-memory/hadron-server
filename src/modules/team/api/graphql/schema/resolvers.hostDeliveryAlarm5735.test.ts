/**
 * #5735 (Proposed section beside hrn:node:hadronmemory.com:specs:cor:agt:070:11; R6, R7 of 2026-12-01) — one alarm per
 * (App, host) when the host stops delivering: its due wakes age past the window and it acknowledges none. One recovery,
 * held per-worker dark notices, and the App's window setting.
 *
 * Driven through the real doors and the minute pass (`taskStallTick`). Time is controlled by `Date` fakes: a message is
 * posted at T0 (the database clock), and acknowledgements and passes happen at `after(n)` minutes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureChannelWithRoot } from '../../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { taskStallTick } from '../../../../proj/jobs/taskStallEvaluator.js';
import { waitForLockWaiters } from '../../../../../shared/test/lockWait.js';
import { evaluateHostDelivery, recordHostDeliveryAck } from '../../../lib/agentTasks/hostDelivery.js';
import { evaluateDarkWorkers, unackedWakeAges } from '../../../lib/agentTasks/darkWorker.js';
import { wakeDueOwners } from '../../../../proj/lib/agentTasks/stall.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

// #6139: this file's slowest tests (dark notices held while the host alarm is open) run several stall passes after a heavy fixture and take
// about 3 s on an idle host; on a loaded merge train (12 workers) they crossed vitest's 5 s default and failed at about 6 s, then passed on the
// rerun. The assertions are unchanged; only the budget is.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const F = resolvers as any;

const MIN = 60_000;
let T0 = new Date();
const after = (minutes: number) => new Date(T0.getTime() + minutes * MIN);
/** Run `fn` with the server's JS clock at `after(minutes)`. */
async function at<T>(minutes: number, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(after(minutes));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return (e as GraphQLError).extensions?.code as string;
  }
  return undefined;
}

type Id = { id: string };
type Name = 'Kit' | 'Ada' | 'Rook' | 'Lead';
let org: { id: string; urn: string };
let app: Id;
let manager: Id;
let participant: Id;
let outsider: Id;
let agentId: string;
const w = {} as Record<Name, Id>;
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let key1: Id; // orca1: Kit, Ada
let key2: Id; // orca2: Rook
let foreignKey: Id;
let foreignApp: Id;

const keyCtx = (k: Id, appId = app.id): Context => ({ db, appId, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;

async function mkKey(appId: string, hostId: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const k = await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: hostId }, select: { id: true } });
  await joinHostForKey(db, k.id, hostId);
  await M.grantAppKeyScope({}, { id: k.id, scope: 'attention:deliver' }, ctx(manager.id));
  await M.grantAppKeyScope({}, { id: k.id, scope: 'host:operate', hostId }, ctx(manager.id));
  return k;
}
const register = (k: Id, hostId: string, workers: Id[]) =>
  M.registerHost({}, { input: { appRef: app.id, label: hostId, pollIntervalSeconds: 60, workers: workers.map((x) => ({ worker: x.id, family: 'claude', worktrees: [] })) } }, keyCtx(k));

async function say(names: Name[], body = 'please look') {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  const mentions = names.map((n) => n.toLowerCase());
  return appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: body, data: { authorName: 'Boss', mentions } } }),
    { asChannel: true });
}
/** A live session whose latest activity is `touched` minutes after T0 (negative: before). */
const bind = (name: Name, touched = -60) =>
  db.session.create({ data: { id: generateId(), appId: app.id, userId: manager.id, workerId: w[name].id, agentId, type: 'DEVELOPER', startedAt: after(-120), updatedAt: after(touched) } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Delivery', urn: `delivery-${n}.example` }, select: { id: true, urn: true } });
  const user = (label: string, offset: number) =>
    db.user.create({ data: { githubId: offset + n, githubUsername: `hd-${label}-${n}`, roles: ['READER'] }, select: { id: true } });
  manager = await user('m', 71_000_000);
  participant = await user('p', 72_000_000);
  outsider = await user('o', 73_000_000);
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  foreignApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: participant.id, role: 'member' } });
  for (const name of ['Lead', 'Kit', 'Ada', 'Rook'] as const) {
    w[name] = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: manager.id, heldAt: new Date(), ...(name === 'Lead' ? {} : { reportsToWorkerId: w.Lead.id }) },
      select: { id: true },
    });
  }
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  for (const x of Object.values(w)) await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: x.id, role: 'BOTH' } });
  key1 = await mkKey(app.id, 'orca1');
  key2 = await mkKey(app.id, 'orca2');
  foreignKey = await mkKey(foreignApp.id, 'orca1');
  await register(key1, 'orca1', [w.Kit, w.Ada]);
  await register(key2, 'orca2', [w.Rook]);
  T0 = new Date();
  // Registered long ago: a host is judged only once it has been known for a whole window.
  await db.hostRegistration.updateMany({ data: { registeredAt: after(-240) } });
  for (const name of ['Kit', 'Ada', 'Rook'] as const) await bind(name);
});
afterEach(() => vi.useRealTimers());

const tick = (minutes: number) => at(minutes, () => taskStallTick(db, after(minutes)));
const events = (type: string) => db.agentTeamEvent.findMany({ where: { appId: app.id, type }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const alarms = () => events('alarm.host-delivery');
const recoveries = () => events('host.delivery-recovered');
const hostsAlarmed = async () => (await alarms()).map((a) => (a.payload as any).hostId).sort();
type Wake = { worker: { id: string }; proof: string };
const dueAs = (c: Context, minutes: number): Promise<Wake[]> => at(minutes, async (): Promise<Wake[]> => (await Q.dueWakes({}, { appRef: app.id }, c)).wakes);
const dueFor = (k: Id, minutes: number) => dueAs(keyCtx(k), minutes);
const proofOf = (wakes: Wake[], name: Name) => wakes.find((x) => x.worker.id === w[name].id)!.proof;
const ack = (minutes: number, c: Context, proofs: string[]) => at(minutes, () => M.acknowledgeWakes({}, { proofs }, c));
/** Host orca1 reads and acknowledges `name`'s wake at `minutes`. */
const deliver = async (name: Name, minutes: number, k: Id = key1) => ack(minutes, keyCtx(k), [proofOf(await dueFor(k, minutes), name)]);
const darkPosts = async () => (await db.node.findMany({ where: { messageChannelId: channel.id, nodeType: 'chat-message' }, orderBy: { seq: 'asc' } }))
  .map((m) => m.content ?? '').filter((c) => c.includes('has gone dark'));
const woken = async (eventId: string) =>
  (await db.agentTeamAlarmSchedule.findMany({ where: { eventId }, orderBy: { chainIndex: 'asc' } })).map((r) => r.wokenAt !== null);
const darkAlarmOf = async (name: Name) => db.agentTeamEvent.findFirst({ where: { subjectWorkerId: w[name].id, type: 'alarm.dark-worker' } });
const setWindows = (data: { deliveryHostAlarmWindowSeconds?: number; deliveryDarkAlarmWindowSeconds?: number }) => db.app.update({ where: { id: app.id }, data });

describe('one alarm for the host (acceptance 1, 3)', () => {
  it('raises exactly one alarm for several workers of one host, naming the host; later and concurrent passes add none', async () => {
    await say(['Kit', 'Ada']);
    await at(11, () => Promise.all([taskStallTick(db, after(11)), taskStallTick(db, after(11))]));
    await tick(12);
    await tick(30);
    const [alarm, ...rest] = await alarms();
    expect(rest).toEqual([]);
    expect(alarm).toMatchObject({ taskId: null, subjectWorkerId: null, severity: 'alarm', chain: [{ userId: manager.id, via: 'manager' }] });
    expect(alarm.payload).toMatchObject({ hostId: 'orca1', windowSeconds: 600, lastAcknowledgedAt: null, overdueWorkerCount: 2 });
    expect((alarm.payload as any).oldestWakeAgeSeconds).toBeGreaterThan(600);
    expect(new Date((alarm.payload as any).episodeStart).getTime()).toBeLessThan(after(1).getTime());
    expect(await woken(alarm.id)).toEqual([true]);
    expect(await darkPosts()).toEqual([]);
  });

  it('does not alarm at the window, only past it', async () => {
    await say(['Kit']);
    await tick(9);
    expect(await alarms()).toEqual([]);
    await tick(11);
    expect(await alarms()).toHaveLength(1);
  });

  it('alarms while the host keeps refreshing its registration, and for a lapsed registration', async () => {
    await say(['Kit', 'Rook']);
    await at(8, () => register(key1, 'orca1', [w.Kit, w.Ada]));
    await db.hostRegistration.updateMany({ where: { appId: app.id, hostId: 'orca2' }, data: { lostAt: after(2) } });
    await tick(11);
    expect(await hostsAlarmed()).toEqual(['orca1', 'orca2']);
  });
});

describe('what counts as the host acknowledging (acceptance 2)', () => {
  it('an accepted wake acknowledgement inside the window holds the alarm off; past the window it is raised', async () => {
    await say(['Kit', 'Ada']);
    await deliver('Kit', 8);
    await tick(15);
    expect(await alarms()).toEqual([]);
    await tick(19);
    const [alarm] = await alarms();
    // Both wakes count: an acknowledged mention wake stays due until its worker reads it (cor:agt:080:04).
    expect(alarm.payload).toMatchObject({ hostId: 'orca1', overdueWorkerCount: 2, lastAcknowledgedAt: expect.any(String) });
    expect(Math.abs(new Date((alarm.payload as any).lastAcknowledgedAt).getTime() - after(8).getTime())).toBeLessThan(5_000);
    expect((alarm.payload as any).episodeStart).toBe((alarm.payload as any).lastAcknowledgedAt);
  });

  it('an accepted delivery batch acknowledgement counts too', async () => {
    await say(['Kit', 'Ada']);
    await at(8, async () => {
      const page = await Q.deliveryBatches({}, { appRef: app.id }, keyCtx(key1));
      const batch = page.batches.find((b: any) => b.worker.id === w.Kit.id);
      expect(await M.acknowledgeDeliveryBatches({}, { batchIds: [batch.id] }, keyCtx(key1))).toMatchObject({ acknowledged: 1 });
    });
    await tick(15);
    expect(await alarms()).toEqual([]);
  });

  it.each([
    ['a read, empty or not', async () => { await dueFor(key1, 8); await at(8, () => Q.deliveryBatches({}, { appRef: app.id }, keyCtx(key1))); }],
    ['a registration refresh', async () => { await at(8, () => register(key1, 'orca1', [w.Kit, w.Ada])); }],
    ['an empty batch acknowledgement', async () => { await at(8, () => M.acknowledgeDeliveryBatches({}, { batchIds: [] }, keyCtx(key1))); }],
    ['a refused acknowledgement', async () => { expect(await code(ack(8, keyCtx(key1), ['not-a-proof']))).toBe('WAKE_PROOF_INVALID'); }],
    ['an acknowledgement by a person', async () => {
      const wakes: Wake[] = await dueAs(ctx(manager.id), 8);
      await ack(8, ctx(manager.id), [proofOf(wakes, 'Kit')]);
    }],
    ['another host acknowledging its own worker', async () => { await deliver('Rook', 8, key2); }],
  ])('%s does not count', async (_label, act) => {
    await say(['Kit', 'Ada', 'Rook']);
    await act();
    await tick(15);
    expect(await hostsAlarmed()).toContain('orca1');
  });

  it('a replayed (unchanged) acknowledgement does not refresh the last acknowledgement', async () => {
    await say(['Kit', 'Ada']);
    const proof = proofOf(await dueFor(key1, 0), 'Kit');
    expect(await ack(0, keyCtx(key1), [proof])).toMatchObject({ acknowledged: 1 });
    expect(await ack(8, keyCtx(key1), [proof])).toMatchObject({ acknowledged: 0, unchanged: 1 });
    await tick(15);
    expect(await hostsAlarmed()).toEqual(['orca1']);
  });

  it('a host registered less than a window ago is not judged yet', async () => {
    await say(['Kit']);
    await db.hostRegistration.updateMany({ where: { appId: app.id, hostId: 'orca1' }, data: { registeredAt: after(5) } });
    await tick(11);
    expect(await alarms()).toEqual([]);
    await tick(16);
    expect(await alarms()).toHaveLength(1);
  });
});

describe('no false alarm (acceptance 5)', () => {
  const control = async (minutes = 15) => {
    await say(['Rook']);
    await tick(minutes);
    expect(await hostsAlarmed()).toEqual(['orca2']);
  };

  it('a worker whose live session was active inside the window', async () => {
    await say(['Kit']);
    await db.session.updateMany({ where: { workerId: w.Kit.id }, data: { updatedAt: after(10) } });
    await control();
  });
  it('a worker with no live session', async () => {
    await say(['Kit']);
    await db.session.updateMany({ where: { workerId: w.Kit.id }, data: { endedAt: after(0) } });
    await control();
  });
  it('a paused worker', async () => {
    await say(['Kit']);
    await db.workerWakeSettings.create({ data: { workerId: w.Kit.id, pausedUntil: after(600) } });
    await control();
  });
  // A `halt` stops a worker's ticks but leaves its mention wakes derived, so only the exemption keeps them out.
  it('a halted (stopped) worker', async () => {
    await say(['Kit']);
    // A stop signal is accepted only for a lane whose consumer declared it takes STOP notices (#2169).
    await Q.dueWakes({}, { appRef: app.id, accepts: ['STOP'] }, keyCtx(key1));
    await M.setTeamStopSignal({}, { input: { appRef: app.id, level: 'HALT', scope: 'WORKER', worker: 'Kit' } }, ctx(manager.id));
    await control();
  });
  it('a paused team', async () => {
    await say(['Kit', 'Rook']);
    await db.app.update({ where: { id: app.id }, data: { teamPausedAt: after(1) } });
    await tick(15);
    expect(await alarms()).toEqual([]);
    await db.app.update({ where: { id: app.id }, data: { teamPausedAt: null, teamResumedAt: after(15) } });
    await tick(20); // paused time never counts
    expect(await alarms()).toEqual([]);
    await tick(27);
    expect(await hostsAlarmed()).toEqual(['orca1', 'orca2']);
  });
  it('a retired worker', async () => {
    await say(['Kit']);
    await db.worker.update({ where: { id: w.Kit.id }, data: { retiredAt: after(1) } });
    await control();
  });
  it('wake age that is only an evaluator gap', async () => {
    await say(['Kit']);
    await db.stallEvaluatorState.create({ data: { id: 'platform', lastPassAt: after(10), lastGapEndedAt: after(10) } });
    await tick(15);
    expect(await alarms()).toEqual([]);
    await tick(21);
    expect(await alarms()).toHaveLength(1);
  });
  it('a wake withheld by the daily wake budget', async () => {
    await say(['Kit']);
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 0 } });
    await tick(15);
    expect(await alarms()).toEqual([]);
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 100 } });
    await tick(16);
    expect(await alarms()).toHaveLength(1);
  });
  it('a wake already holding a budget slot counts even when the budget is spent', async () => {
    await say(['Kit']);
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 1 } });
    await dueFor(key1, 14); // reserves the one slot
    await tick(15);
    expect(await hostsAlarmed()).toEqual(['orca1']);
  });
});

describe('recovery and the end of an episode (acceptance 4)', () => {
  const open = async () => { await say(['Kit', 'Ada']); await tick(11); expect(await alarms()).toHaveLength(1); };

  it('the next accepted acknowledgement writes exactly one host.delivery-recovered, under concurrent acknowledgements', async () => {
    await open();
    const wakes = await dueFor(key1, 12);
    await at(12, () => Promise.all([
      M.acknowledgeWakes({}, { proofs: [proofOf(wakes, 'Kit')] }, keyCtx(key1)),
      M.acknowledgeWakes({}, { proofs: [proofOf(wakes, 'Ada')] }, keyCtx(key1)),
    ]));
    const rec = await recoveries();
    expect(rec).toHaveLength(1);
    expect(rec[0]).toMatchObject({ taskId: null, subjectWorkerId: null, severity: null });
    expect(rec[0].payload).toEqual({ hostId: 'orca1' });
    await tick(13);
    expect(await recoveries()).toHaveLength(1);
    expect(await alarms()).toHaveLength(1);
  });

  it('a delivery batch acknowledgement ends it too, and a later outage opens a new episode', async () => {
    await open();
    await at(12, async () => {
      const page = await Q.deliveryBatches({}, { appRef: app.id }, keyCtx(key1));
      await M.acknowledgeDeliveryBatches({}, { batchIds: page.batches.map((b: any) => b.id) }, keyCtx(key1));
    });
    expect(await recoveries()).toHaveLength(1);
    await say(['Kit', 'Ada'], 'again');
    await tick(25);
    expect(await alarms()).toHaveLength(2);
  });

  it('another host, a person and another App end nothing', async () => {
    await say(['Kit', 'Ada', 'Rook']);
    await db.hostRegistration.updateMany({ where: { appId: app.id, hostId: 'orca2' }, data: { registeredAt: after(30) } });
    await tick(11);
    expect(await hostsAlarmed()).toEqual(['orca1']);
    await deliver('Rook', 12, key2);
    const wakes: Wake[] = await dueAs(ctx(manager.id), 12);
    const proof = proofOf(wakes, 'Kit');
    expect(await code(ack(12, keyCtx(foreignKey, foreignApp.id), [proof]))).toBeDefined();
    await ack(12, ctx(manager.id), [proof]);
    await tick(13);
    expect(await recoveries()).toEqual([]);
    // Still open: no second alarm for this host although the condition holds.
    await tick(40);
    expect((await hostsAlarmed()).filter((h) => h === 'orca1')).toHaveLength(1);
    expect(await recoveries()).toEqual([]);
  });

  it('wakes that stop being due without the host acknowledging leave it open', async () => {
    await open();
    await db.worker.updateMany({ where: { id: { in: [w.Ada.id] } }, data: { retiredAt: after(12) } });
    await db.session.updateMany({ where: { workerId: w.Kit.id }, data: { endedAt: after(12) } });
    await tick(13);
    await db.session.updateMany({ where: { workerId: w.Kit.id }, data: { endedAt: null } });
    await tick(30);
    expect(await alarms()).toHaveLength(1);
  });

  it.each([
    ['the App is uninstalled', () => db.app.update({ where: { id: app.id }, data: { uninstalledAt: after(12) } })],
    ['the host is removed', () => at(12, () => M.removeAgentTeamHost({}, { input: { appRef: app.id, hostId: 'orca1' } }, ctx(manager.id)))],
    ['the registration lists no unretired worker', () => db.worker.updateMany({ where: { id: { in: [w.Kit.id, w.Ada.id] } }, data: { retiredAt: after(12) } })],
  ] as const)('closes with no recovery event when %s', async (_label, act) => {
    await open();
    const [alarm] = await alarms();
    await act();
    await tick(13);
    const [row] = await db.$queryRaw<{ ended_at: Date | null }[]>`SELECT ended_at FROM host_delivery_episodes WHERE event_id = ${alarm.id}`;
    expect(row.ended_at).not.toBeNull();
    expect(await recoveries()).toEqual([]);
    await tick(40);
    expect(await alarms()).toHaveLength(1); // nothing reopens it
  });

  it('acknowledging the alarm ends no episode', async () => {
    await open();
    const [alarm] = await alarms();
    await M.acknowledgeAlarm({}, { eventId: alarm.id }, ctx(manager.id));
    await tick(30);
    expect(await alarms()).toHaveLength(1);
    expect(await recoveries()).toEqual([]);
  });
});

describe('dark notices are held while the host alarm is open (R7, acceptance 6)', () => {
  beforeEach(() => setWindows({ deliveryDarkAlarmWindowSeconds: 900 }));

  it('records the dark alarm with no post and no wake; after recovery a still-dark worker is told once, a recovered one never', async () => {
    await say(['Kit', 'Ada']);
    await tick(11);
    await tick(20);
    await tick(60);
    const kit = (await darkAlarmOf('Kit'))!;
    const ada = (await darkAlarmOf('Ada'))!;
    expect(kit).toBeTruthy();
    expect(ada).toBeTruthy();
    expect(await darkPosts()).toEqual([]);
    expect(await woken(kit.id)).toEqual([false]);

    await deliver('Ada', 61); // the host is back
    // Ada works again; Kit's wake is still undelivered.
    await db.session.updateMany({ where: { workerId: w.Ada.id }, data: { updatedAt: after(61) } });
    await tick(62);
    expect(await darkPosts()).toEqual(['Kit has gone dark (wake unacknowledged).']);
    expect(await woken(kit.id)).toEqual([true]);
    expect(await woken(ada.id)).toEqual([false]);
    await tick(63);
    expect(await darkPosts()).toHaveLength(1);
  });

  it('times the chain from the release, not from the raise', async () => {
    await db.worker.update({ where: { id: w.Lead.id }, data: { reportsToWorkerId: w.Rook.id } });
    await say(['Kit', 'Ada']);
    await tick(11);
    await tick(20);
    const kit = (await darkAlarmOf('Kit'))!;
    expect(await woken(kit.id)).toEqual([false, false]);
    await deliver('Ada', 90);
    await setWindows({ deliveryHostAlarmWindowSeconds: 86_400 }); // no second outage in this scenario
    await tick(91);
    expect(await woken(kit.id)).toEqual([true, false]);
    await tick(105);
    expect(await woken(kit.id)).toEqual([true, false]);
    await tick(107);
    expect(await woken(kit.id)).toEqual([true, true]);
  });

  it('holds the later escalation wakes of an alarm raised before the host alarm opened', async () => {
    await db.worker.update({ where: { id: w.Lead.id }, data: { reportsToWorkerId: w.Rook.id } });
    await setWindows({ deliveryHostAlarmWindowSeconds: 7200 });
    await say(['Kit', 'Ada']);
    await tick(20);
    const kit = (await darkAlarmOf('Kit'))!;
    expect(await woken(kit.id)).toEqual([true, false]);
    expect(await darkPosts()).toHaveLength(2);
    await setWindows({ deliveryHostAlarmWindowSeconds: 600 });
    await tick(25);
    expect(await hostsAlarmed()).toEqual(['orca1']);
    await tick(90);
    expect(await woken(kit.id)).toEqual([true, false]);
    await deliver('Ada', 91);
    await setWindows({ deliveryHostAlarmWindowSeconds: 86_400 });
    await tick(92);
    expect(await woken(kit.id)).toEqual([true, false]);
    expect(await darkPosts()).toHaveLength(2);
    await tick(108);
    expect(await woken(kit.id)).toEqual([true, true]);
  });

  it('never announces an episode that ended while held', async () => {
    await say(['Kit', 'Ada']);
    await tick(11);
    await tick(20);
    expect(await darkAlarmOf('Kit')).toBeTruthy();
    await db.session.updateMany({ where: { workerId: w.Kit.id }, data: { endedAt: after(21) } });
    await tick(22);
    await deliver('Ada', 23);
    await tick(24);
    expect(await darkPosts()).toEqual([]);
    expect(await woken((await darkAlarmOf('Kit'))!.id)).toEqual([false]);
  });

  it('a worker also listed by a healthy host, and a worker on another host, are told as now', async () => {
    await register(key2, 'orca2', [w.Rook, w.Ada]);
    await db.hostRegistration.updateMany({ data: { registeredAt: after(-240) } });
    await say(['Kit', 'Ada', 'Rook']);
    await db.hostRegistration.updateMany({ where: { appId: app.id, hostId: 'orca2' }, data: { registeredAt: after(500) } });
    await tick(11);
    await tick(20);
    expect(await hostsAlarmed()).toEqual(['orca1']);
    expect((await darkPosts()).sort()).toEqual(['Ada has gone dark (wake unacknowledged).', 'Rook has gone dark (wake unacknowledged).']);
    expect(await woken((await darkAlarmOf('Ada'))!.id)).toEqual([true]);
    expect(await woken((await darkAlarmOf('Kit'))!.id)).toEqual([false]);
  });
});

describe('the window setting (R6, acceptance 7)', () => {
  const get = (c = ctx(manager.id)) => Q.appDeliverySettings({}, { appRef: app.id }, c);
  const set = (input: Record<string, unknown>, c = ctx(manager.id)) => M.setAppDeliverySettings({}, { appRef: app.id, input }, c);

  it('defaults to 600, independent of the per-worker window, and a changed value is honoured', async () => {
    expect(await get()).toMatchObject({ hostAlarmWindowSeconds: 600, darkAlarmWindowSeconds: 1800 });
    expect(await set({ hostAlarmWindowSeconds: 1200 })).toMatchObject({ hostAlarmWindowSeconds: 1200, darkAlarmWindowSeconds: 1800 });
    await say(['Kit']);
    await tick(15);
    expect(await alarms()).toEqual([]);
    await tick(21);
    expect((await alarms())[0].payload).toMatchObject({ windowSeconds: 1200 });
  });

  it.each([299, 86_401, 600.5])('refuses %s', async (v) => {
    await expect(set({ hostAlarmWindowSeconds: v })).rejects.toMatchObject({ extensions: { code: 'DELIVERY_SETTINGS_OUT_OF_RANGE' } });
    expect((await get()).hostAlarmWindowSeconds).toBe(600);
  });
  it.each([300, 86_400])('accepts the bound %s', async (v) => {
    expect((await set({ hostAlarmWindowSeconds: v })).hostAlarmWindowSeconds).toBe(v);
  });
  it('a non-manager is refused', async () => {
    expect(await code(set({ hostAlarmWindowSeconds: 700 }, ctx(participant.id)))).toBe('FORBIDDEN');
    expect(await code(set({ hostAlarmWindowSeconds: 700 }, ctx(outsider.id)))).toBe('APP_NOT_FOUND');
  });
});

describe('who sees it and who may act (acceptance 8)', () => {
  const open = async () => { await say(['Kit', 'Ada']); await tick(11); return (await alarms())[0]; };

  it('the evidence is shown only to a reader of worker internals; an outsider and another App key read nothing', async () => {
    const alarm = await open();
    expect(await F.AgentTeamEvent.payload(alarm, {}, ctx(manager.id))).toMatchObject({ hostId: 'orca1', overdueWorkerCount: 2, episodeStart: expect.any(String) });
    const hidden = await F.AgentTeamEvent.payload(alarm, {}, ctx(outsider.id));
    expect(hidden).toEqual({ hostId: 'orca1', windowSeconds: 600, windowMinutes: 10 });
    await expect(Q.agentTeamEvents({}, { appRef: app.id }, ctx(outsider.id))).rejects.toBeInstanceOf(GraphQLError);
    await expect(Q.agentTeamEvents({}, { appRef: app.id }, keyCtx(foreignKey, foreignApp.id))).rejects.toBeInstanceOf(GraphQLError);
  });

  it('the payload names no worker, channel or memory, and carries no message text or proof', async () => {
    const text = JSON.stringify((await open()).payload);
    for (const secret of [w.Kit.id, w.Ada.id, channel.id, channel.memoryId, 'Kit', 'please look']) expect(text).not.toContain(secret);
  });

  it('only whoever manages the App acknowledges it: not a participant, a host key or a worker', async () => {
    const alarm = await open();
    expect(await code(M.acknowledgeAlarm({}, { eventId: alarm.id }, ctx(participant.id)))).toBe('ALARM_NOT_IN_CHAIN');
    expect(await code(M.acknowledgeAlarm({}, { eventId: alarm.id }, keyCtx(key1)))).toBeDefined();
    expect(await code(runAsActor({ workerId: w.Lead.id, agentId }, () => M.acknowledgeAlarm({}, { eventId: alarm.id }, ctx(participant.id))))).toBeDefined();
    expect((await alarms())[0].acknowledgedAt).toBeNull();
    await M.acknowledgeAlarm({}, { eventId: alarm.id }, ctx(manager.id));
    expect((await alarms())[0].acknowledgedAt).not.toBeNull();
  });
});

describe('guards inside the passes (acceptance 9)', () => {
  it('is judged again inside the opening transaction, serialized against the host acknowledging', async () => {
    await say(['Kit']);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const holding = new Promise<void>((r) => { locked = r; });
    // The acknowledging transaction: it holds the App's wake-budget lock and has not yet committed.
    const acking = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wakebudget:' + app.id}, 0))`;
      locked();
      await gate;
      await recordHostDeliveryAck(tx, app.id, 'orca1', after(10));
    }, { timeout: 120_000 });
    await holding;
    const pass = evaluateHostDelivery(db, after(11)); // its first read sees no acknowledgement
    await waitForLockWaiters(db, 1, 60_000);
    release();
    await acking;
    expect(await pass).toEqual([]);
    expect(await alarms()).toEqual([]);
  });

  it('counts silence from the watch start where one is recorded (the deploy seed)', async () => {
    await say(['Kit']);
    await db.hostDeliveryAck.create({ data: { appId: app.id, hostId: 'orca1', watchedSince: after(5) } });
    await tick(11);
    expect(await alarms()).toEqual([]);
    await tick(16);
    expect((await alarms())[0].payload).toMatchObject({ lastAcknowledgedAt: null });
  });

  it('does not count the time a spent budget withheld a wake the day before', async () => {
    await say(['Kit']);
    // A pass shortly after the next UTC midnight; yesterday's budget was spent.
    const midnight = new Date(Date.UTC(T0.getUTCFullYear(), T0.getUTCMonth(), T0.getUTCDate() + 1));
    const minutes = (midnight.getTime() - T0.getTime()) / MIN;
    await db.session.updateMany({ data: { updatedAt: after(minutes - 60) } });
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 5 } });
    await db.appWakeDay.create({ data: { appId: app.id, day: new Date(midnight.getTime() - 86_400_000), wakes: 5 } });
    expect(await at(minutes + 5, () => evaluateHostDelivery(db, after(minutes + 5)))).toEqual([]);
    expect(await at(minutes + 11, () => evaluateHostDelivery(db, after(minutes + 11)))).toHaveLength(1);
  });

  const twoManagers = () => db.orgMember.create({ data: { organizationId: org.id, userId: participant.id, role: 'ADMIN' } });

  it('a recovery stops the climb to the next manager and records the end', async () => {
    await twoManagers();
    await say(['Kit', 'Ada']);
    await tick(11);
    const [alarm] = await alarms();
    expect(await woken(alarm.id)).toEqual([true, false]);
    await deliver('Ada', 12);
    await tick(30);
    expect((await woken(alarm.id))[1]).toBe(false);
    expect(await db.alarmEscalationEnd.findUnique({ where: { eventId: alarm.id } })).not.toBeNull();
  });

  /** Kit's dark alarm, raised and held under orca1's open alarm, with a two-owner chain. */
  const heldKit = async () => {
    await setWindows({ deliveryDarkAlarmWindowSeconds: 900 });
    await db.worker.update({ where: { id: w.Lead.id }, data: { reportsToWorkerId: w.Rook.id } });
    await say(['Kit', 'Ada']);
    await tick(11);
    await tick(20);
    const kit = (await darkAlarmOf('Kit'))!;
    expect(await woken(kit.id)).toEqual([false, false]);
    return kit;
  };

  it('a held episode stays unwoken after the recovery until the release restarts its chain', async () => {
    const kit = await heldKit();
    await deliver('Ada', 90);
    await wakeDueOwners(db, after(90.5)); // between the acknowledgement and the dark pass: its rows are long due
    expect(await woken(kit.id)).toEqual([false, false]);
  });

  it('a held worker is neither woken nor posted even with no mark on its episode', async () => {
    await setWindows({ deliveryDarkAlarmWindowSeconds: 900 });
    // A test-only trigger that refuses every mark, so only the predicates stand between the held worker and a notice.
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t5735_no_mark() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN NEW.held_at := NULL; RETURN NEW; END $f$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER t5735_no_mark BEFORE INSERT OR UPDATE ON dark_worker_episodes FOR EACH ROW EXECUTE FUNCTION t5735_no_mark()`);
    try {
      await say(['Kit', 'Ada']);
      await tick(11);
      await at(20, () => evaluateDarkWorkers(db, after(20)));
      await wakeDueOwners(db, after(40));
      const kit = (await darkAlarmOf('Kit'))!;
      expect(await woken(kit.id)).toEqual([false]);
      expect(await darkPosts()).toEqual([]);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS t5735_no_mark ON dark_worker_episodes');
      await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS t5735_no_mark()');
    }
  });

  it('marks the alarms it holds in the opening transaction, so a recovery before the next pass wakes nobody early', async () => {
    await db.worker.update({ where: { id: w.Lead.id }, data: { reportsToWorkerId: w.Rook.id } });
    await setWindows({ deliveryDarkAlarmWindowSeconds: 900, deliveryHostAlarmWindowSeconds: 7200 });
    await say(['Kit', 'Ada']);
    await tick(20);
    const kit = (await darkAlarmOf('Kit'))!;
    expect(await woken(kit.id)).toEqual([true, false]);
    await setWindows({ deliveryHostAlarmWindowSeconds: 600 });
    expect(await at(25, () => evaluateHostDelivery(db, after(25)))).toHaveLength(1); // the host pass alone
    await deliver('Ada', 90);
    await wakeDueOwners(db, after(90.5)); // the second owner has been due since 35
    expect(await woken(kit.id)).toEqual([true, false]);
  });

  it('closes the unwoken rows of an episode that ended while held', async () => {
    const kit = await heldKit();
    await db.session.updateMany({ where: { workerId: w.Kit.id }, data: { endedAt: after(21) } });
    await tick(60);
    const rows = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: kit.id } });
    expect(rows.map((r) => [r.wokenAt, r.endedAt !== null])).toEqual([[null, true], [null, true]]);
  });
});

describe('pins from the first review round', () => {
  const open = async () => { await say(['Kit', 'Ada']); await tick(11); return (await alarms())[0]; };

  it('the episode end is scoped to its App: another App\'s host of the same id ends nothing', async () => {
    await open();
    const other = await db.app.create({ data: { organizationId: org.id, name: 'Twin', urn: `${org.urn}:twin` }, select: { id: true } });
    await db.$transaction((tx) => recordHostDeliveryAck(tx, other.id, 'orca1', after(12)));
    expect(await recoveries()).toEqual([]);
    expect(await db.hostDeliveryEpisode.count({ where: { appId: app.id, endedAt: null } })).toBe(1);
    await db.$transaction((tx) => recordHostDeliveryAck(tx, app.id, 'orca1', after(12)));
    expect(await recoveries()).toHaveLength(1);
  });

  it('a replayed delivery batch acknowledgement does not end the episode', async () => {
    await say(['Kit', 'Ada']);
    const id = await at(3, async () => {
      const page = await Q.deliveryBatches({}, { appRef: app.id }, keyCtx(key1));
      const batch = page.batches.find((b: any) => b.worker.id === w.Kit.id);
      expect(await M.acknowledgeDeliveryBatches({}, { batchIds: [batch.id] }, keyCtx(key1))).toMatchObject({ acknowledged: 1 });
      return batch.id as string;
    });
    await tick(14);
    expect(await alarms()).toHaveLength(1);
    expect(await at(15, () => M.acknowledgeDeliveryBatches({}, { batchIds: [id] }, keyCtx(key1)))).toMatchObject({ acknowledged: 0, unchanged: 1 });
    expect(await recoveries()).toEqual([]);
  });

  it('a removed host does not keep a worker\'s notices from being held', async () => {
    await setWindows({ deliveryDarkAlarmWindowSeconds: 900 });
    // A third host that lists Kit and Ada was removed: its registration still lists them, and it has no alarm.
    await db.agentTeamHost.create({ data: { id: generateId(), appId: app.id, hostId: 'orca3', label: 'orca3', removedAt: after(-10), removedByUserId: manager.id } });
    const reg = await db.hostRegistration.create({ data: { appId: app.id, hostId: 'orca3', label: 'orca3', pollIntervalSeconds: 60, refreshedAt: after(-10), registeredAt: after(-240), lostAt: after(-10) } });
    await db.hostRegistrationWorker.createMany({ data: [w.Kit, w.Ada].map((x) => ({ registrationId: reg.id, workerId: x.id, family: 'claude', worktrees: [] })) });
    await say(['Kit', 'Ada']);
    await tick(11);
    await tick(20);
    expect(await hostsAlarmed()).toEqual(['orca1']);
    expect(await darkAlarmOf('Kit')).toBeTruthy();
    expect(await darkPosts()).toEqual([]);
    expect(await woken((await darkAlarmOf('Kit'))!.id)).toEqual([false]);
  });

  it('counts exactly the wakes a spending read could issue under a spent daily budget (parity with the budget)', async () => {
    await say(['Kit', 'Ada']);
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 1 } });
    const issued = (await dueFor(key1, 0)).length; // the spending read reserves the one slot and withholds the other
    expect(issued).toBe(1);
    await tick(11);
    expect((await alarms())[0].payload).toMatchObject({ overdueWorkerCount: 1 });
  });

  it('deriving only some workers\' wakes gives those workers the same ages as deriving all of them', async () => {
    await say(['Kit', 'Ada', 'Rook']);
    const all = new Map([w.Kit, w.Ada, w.Rook].map((x) => [x.id, null as Date | null]));
    const full = await unackedWakeAges(db, { id: app.id, organizationId: org.id, ownerUserId: null }, all, 60, after(30));
    const some = await unackedWakeAges(db, { id: app.id, organizationId: org.id, ownerUserId: null }, new Map([[w.Ada.id, null as Date | null]]), 60, after(30));
    expect(full.size).toBe(3);
    expect([...some]).toEqual([[w.Ada.id, full.get(w.Ada.id)]]);
  });
});

describe('pins from the local review', () => {
  it('a chain already started before the hold falls due one window after the release for its next owner, not two', async () => {
    const boss = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name: 'Boss', slug: 'boss', role: 'engineer', heldByUserId: manager.id, heldAt: new Date() }, select: { id: true } });
    await db.worker.update({ where: { id: w.Rook.id }, data: { reportsToWorkerId: boss.id } });
    await db.worker.update({ where: { id: w.Lead.id }, data: { reportsToWorkerId: w.Rook.id } });
    await setWindows({ deliveryDarkAlarmWindowSeconds: 900, deliveryHostAlarmWindowSeconds: 7200 });
    await say(['Kit', 'Ada']);
    await tick(20);
    await tick(36);
    const kit = (await darkAlarmOf('Kit'))!;
    expect(await woken(kit.id)).toEqual([true, true, false]); // two owners woken before the hold
    await setWindows({ deliveryHostAlarmWindowSeconds: 600 });
    await tick(40);
    // (orca2 may alarm too: Rook is woken as an owner and its wake is not delivered; irrelevant to Kit, who is on orca1 only.)
    expect(await hostsAlarmed()).toContain('orca1');
    await deliver('Ada', 90);
    await setWindows({ deliveryHostAlarmWindowSeconds: 86_400 });
    await tick(91); // the release: the third owner is due 15 minutes later, at 106
    await tick(105);
    expect(await woken(kit.id)).toEqual([true, true, false]);
    await tick(107);
    expect(await woken(kit.id)).toEqual([true, true, true]);
  });

  it('a host removed and added again is watched from the re-add, not from its earlier silence', async () => {
    await say(['Kit', 'Ada']);
    await deliver('Kit', 1); // the host has an acknowledgement on record before it is removed
    await at(5, () => M.removeAgentTeamHost({}, { input: { appRef: app.id, hostId: 'orca1' } }, ctx(manager.id)));
    await at(8, () => M.joinAgentTeamHost({}, { input: { appRef: app.id, hostId: 'orca1' } }, ctx(manager.id)));
    await tick(11); // silent since its acknowledgement at 1 would be a whole window; watched from the re-add at 8, it is not
    expect(await alarms()).toEqual([]);
    await tick(19);
    expect(await alarms()).toHaveLength(1);
  });
});

describe('load tolerance (#6139)', () => {
  // Behavioural: vitest's default 5 s test timeout fails this test; the raised one lets it finish. (The config is not readable at run time.)
  it('has a test budget above vitest\'s 5 s default: the three slowest tests take 3 s idle and crossed it on a loaded merge train', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5_500));
  });
});
