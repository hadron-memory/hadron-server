/**
 * #5704 (Holger QAI, answer A: D-2026-12-01-R4; recipient V83; climb and acknowledgement cor:agt:050:18 to :20, :24) — a
 * relaunch refusal or failure that lasts longer than the App's `relaunchAlarmMinutes` (default 60) raises ONE task-less
 * `alarm.relaunch-stuck` that climbs the worker's reporting line until someone acknowledges it.
 *
 * The pins drive only the doors that already exist: the host's terminal report (`setHostWorkerTerminals`), the stall
 * evaluator's pass (`taskStallTick`) on a set clock, `acknowledgeAlarm`, `setAgentTaskStallSchedule` and the event reads.
 * `Date` is faked (and only `Date`), so the server's store time of a report is the test's clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../auth/middleware/auth.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import * as workerGate from '../../../platform/api/graphql/schema/resolvers.worker.js';
import { joinHostForKey } from '../../test/agentTeamHost.js';
import { settleRepairNotices } from './hostRepairNotice.js';
import { taskStallTick } from '../../../proj/jobs/taskStallEvaluator.js';
import { readFileSync } from 'node:fs';
import { RELAUNCH_FAILED_REASONS, RELAUNCH_REFUSED_REASONS } from '../workerTerminal.js';
import { CHOSEN_STATE_REASONS, evaluateRelaunchStuck, noteRelaunchReport } from './relaunchStuck.js';
import { pendingTaskWakes } from '../../../proj/lib/agentTasks/taskWakes.js';
import { touchLiveSession } from '../../../platform/lib/sessionActivity.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const E = (resolvers as any).AgentTeamEvent;
const TYPE = 'alarm.relaunch-stuck';
const MIN = 60_000;
const T0 = new Date('2026-12-01T12:00:00.000Z').getTime();
const at = (min: number) => new Date(T0 + min * MIN);

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
let org: { id: string; urn: string };
let app: { id: string; urn: string };
let manager: { id: string };
let member: { id: string };
let holder: { id: string };
let boss: { id: string };
let mara: { id: string }; // Kit reports to Mara, Mara to Boss: Kit's chain is [Mara, Boss]
let kit: { id: string };
let channel: { id: string };
let key: { id: string };
let kitSession: { id: string };
const keyCtx = (): Context => ({ db, appId: app.id, appKeyId: key.id, organizationId: org.id, roles: [] }) as Context;

/** Send one batch as the host at minute `min` of the test clock (the server's store time). */
const send = async (min: number, reports: unknown[]) => {
  vi.setSystemTime(at(min));
  const r = await M.setHostWorkerTerminals({}, { input: { appRef: app.id, reports } }, keyCtx());
  await settleRepairNotices();
  return r;
};
/** A dark report checked at `min` (each later report must be checked later, or it is refused as stale). */
const dark = (min: number, extra: Record<string, unknown> = {}) => ({
  worker: kit.id, status: 'dark', prompt: 'unknown', reason: 'bare_shell', lastTurnAt: null, checkedAt: at(min), ...extra,
});
const refused = (min: number, repairReason = 'NO_LAUNCHER_PROFILE', attempt = 1) => dark(min, { repair: 'RELAUNCH_REFUSED', repairReason, attempt });
const failed = (min: number, repairReason = 'TIMEOUT', attempt = 1) => dark(min, { repair: 'RELAUNCH_FAILED', repairReason, attempt });
const outcome = (min: number, repair: 'NO_SNAPSHOT' | 'CAP_REACHED') => dark(min, { repair });
/** One stall evaluator pass at minute `min`. */
const tick = async (min: number) => {
  vi.setSystemTime(at(min));
  return taskStallTick(db, at(min));
};
const alarms = () => db.agentTeamEvent.findMany({ where: { type: TYPE }, orderBy: { createdAt: 'asc' } });
const scheduleOf = (eventId: string) => db.agentTeamAlarmSchedule.findMany({ where: { eventId }, orderBy: { chainIndex: 'asc' } });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions?.code) : `THREW ${String(e)}`;
  }
};
const posts = async () =>
  (await db.node.findMany({ where: { messageChannelId: channel.id, nodeType: 'chat-message' }, orderBy: { seq: 'asc' } })) as any[];
const readEvents = (c: Context) => Q.agentTeamEvents({}, { appRef: app.id, types: [TYPE] }, c);
/**
 * A client whose FIRST call of `model.method` is followed by `then`, so a change can land between two reads of one pass
 * (#5867: between the pass's read and `raise()`). Everything else passes through to the real client.
 */
const withSeam = (model: string, method: string, then: () => Promise<void>) => {
  let fired = false;
  const bound = (target: any, prop: string | symbol) => {
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== model) return bound(target, prop);
      const delegate = Reflect.get(target, prop, target) as any;
      return new Proxy(delegate, {
        get(d, name) {
          if (name !== method) return bound(d, name);
          return async (...args: unknown[]) => {
            const result = await d[name](...args);
            if (!fired) {
              fired = true;
              await then();
            }
            return result;
          };
        },
      });
    },
  }) as typeof db;
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: at(-10) });
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Stuck', urn: `stuck-${n}.example` }, select: { id: true, urn: true } });
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `rs-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  manager = await u(71, 'manager');
  member = await u(72, 'member');
  holder = await u(73, 'holder');
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  for (const id of [member.id, holder.id]) await db.appMember.create({ data: { appId: app.id, userId: id, role: 'member' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id })).channel;
  const w = (name: string, reportsTo: string | null = null) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), reportsToWorkerId: reportsTo }, select: { id: true } });
  boss = await w('Boss');
  mara = await w('Mara', boss.id);
  kit = await w('Kit', mara.id);
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
  await joinHostForKey(db, key.id, 'orca1');
  await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: 'orca1' }, ctx(manager.id));
  await M.registerHost(
    {},
    { input: { appRef: app.id, label: 'Orca One', pollIntervalSeconds: 60, workers: [boss, mara, kit].map((x) => ({ worker: x.id, family: 'claude' })) } },
    keyCtx(),
  );
  // Kit's worker session is open (its agent is gone; nothing ends a session because it went quiet, #1114).
  kitSession = await db.session.create({
    data: { id: generateId(), userId: holder.id, workerId: kit.id, agentId: agent.id, type: 'DEVELOPER', startedAt: at(-10), updatedAt: at(-10) },
    select: { id: true },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('acceptance 1 and 2: one alarm past the limit, none before it', () => {
  it('(hold) at 59 minutes no alarm exists', async () => {
    await send(0, [refused(0)]);
    await tick(59);
    expect(await alarms()).toEqual([]);
  });

  it('past 60 minutes with one stored refusal and no further report: exactly one alarm, the V83 chain, the closed codes only', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    const [a, ...rest] = await alarms();
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ appId: app.id, taskId: null, subjectWorkerId: kit.id, severity: 'alarm' });
    expect(a.chain).toEqual([{ workerId: mara.id }, { workerId: boss.id }]);
    expect(a.payload).toEqual({ repair: 'RELAUNCH_REFUSED', repairReason: 'NO_LAUNCHER_PROFILE', limitMinutes: 60 });
    // A second pass, and two concurrent passes, add none.
    await tick(62);
    await Promise.all([tick(63), taskStallTick(db, at(63))]);
    expect(await alarms()).toHaveLength(1);
  });
});

describe('acceptance 3: which reports open an episode', () => {
  it('each of the four stay-down outcomes opens one', async () => {
    const cases: [string, (m: number) => Record<string, unknown>][] = [
      ['RELAUNCH_REFUSED', (m) => refused(m)],
      ['RELAUNCH_FAILED', (m) => failed(m)],
      ['CAP_REACHED', (m) => outcome(m, 'CAP_REACHED')],
      ['NO_SNAPSHOT', (m) => outcome(m, 'NO_SNAPSHOT')],
    ];
    let base = 0;
    for (const [repair, report] of cases) {
      // Each case ends the previous episode with a relaunch, then opens a new one and lets it pass the limit.
      await send(base, [dark(base, { repair: 'RELAUNCHED', attempt: 1 })]);
      await send(base + 1, [report(base + 1)]);
      await tick(base + 62);
      const last = (await alarms()).at(-1);
      expect(last?.payload, repair).toMatchObject({ repair, limitMinutes: 60 });
      base += 100;
    }
    expect(await alarms()).toHaveLength(4);
    // NO_SNAPSHOT and CAP_REACHED carry no reason.
    expect((await alarms()).slice(2).map((a) => (a.payload as any).repairReason)).toEqual([null, null]);
  });

  for (const reason of ['PAUSED', 'HALTED', 'LEAVE_ALONE']) {
    it(`a refusal for ${reason} opens none (someone chose that state)`, async () => {
      await send(0, [refused(0, reason)]);
      await tick(61);
      await tick(200);
      expect(await alarms()).toEqual([]);
    });
  }

  it('a worker with no open session opens none', async () => {
    await db.session.update({ where: { id: kitSession.id }, data: { endedAt: at(-5) } });
    await send(0, [refused(0)]);
    // No episode row at all, not one the next pass ends.
    expect(await db.relaunchStuckEpisode.count()).toBe(0);
    await tick(61);
    expect(await alarms()).toEqual([]);
  });

  it('a worker PENDING as PAUSED, or as TEAM_PAUSED, opens none', async () => {
    await db.workerWakeSettings.create({ data: { workerId: kit.id, pausedUntil: at(500) } });
    await send(0, [refused(0)]);
    expect(await db.relaunchStuckEpisode.count()).toBe(0);
    await tick(61);
    expect(await alarms()).toEqual([]);
    await db.workerWakeSettings.update({ where: { workerId: kit.id }, data: { pausedUntil: null } });
    await db.app.update({ where: { id: app.id }, data: { teamPausedAt: at(70) } });
    await send(70, [failed(70)]);
    expect(await db.relaunchStuckEpisode.count()).toBe(0);
    await tick(140);
    expect(await alarms()).toEqual([]);
  });
});

describe('acceptance 4 and 5: the climb and acknowledgement', () => {
  it('unacknowledged, the next owner is woken after a further limit', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    const [a] = await alarms();
    let rows = await scheduleOf(a.id);
    expect(rows.map((r) => [r.chainIndex, r.dueAt.getTime(), r.wokenAt?.getTime() ?? null])).toEqual([
      [0, at(61).getTime(), at(61).getTime()],
      [1, at(121).getTime(), null],
    ]);
    await tick(120);
    expect((await scheduleOf(a.id))[1].wokenAt).toBeNull();
    await tick(121);
    rows = await scheduleOf(a.id);
    expect(rows[1].wokenAt?.getTime()).toBe(at(121).getTime());
  });

  it('the wake reaches the nearest owner while the episode is open, names no repair code, and stops when it ends', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    const [a] = await alarms();
    const [wake] = (await pendingTaskWakes(db, [mara.id], at(62))).get(mara.id) ?? [];
    expect(wake).toMatchObject({ workerId: mara.id, eventId: a.id, chainIndex: 0, event: 'ALARM', handle: 'RELAUNCH' });
    expect(wake.title).toContain('Kit');
    expect(wake.title).not.toMatch(/RELAUNCH_REFUSED|NO_LAUNCHER_PROFILE/);
    expect((await pendingTaskWakes(db, [boss.id], at(62))).get(boss.id)).toBeUndefined();
    await send(70, [dark(70, { repair: 'RELAUNCHED', attempt: 1 })]);
    expect((await pendingTaskWakes(db, [mara.id], at(71))).get(mara.id)).toBeUndefined();
  });

  it('acknowledged, no higher owner is woken, and the continuing episode raises nothing more', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    const [a] = await alarms();
    vi.setSystemTime(at(70));
    await M.acknowledgeAlarm({}, { eventId: a.id }, ctx(manager.id));
    await tick(130);
    await tick(400);
    expect((await scheduleOf(a.id))[1].wokenAt).toBeNull();
    // The refusal goes on (a later report of the same kind) and the episode with it: still one alarm.
    await send(401, [refused(401, 'NO_LAUNCHER_PROFILE', 2)]);
    await tick(600);
    expect(await alarms()).toHaveLength(1);
  });
});

describe('acceptance 6: each end, before the raise and after it', () => {
  // `atReport`: the end is written with the report, at its store time; every other end is the pass's, at the pass's clock.
  type End = { name: string; end: (min: number) => Promise<void>; restore?: (min: number) => Promise<void>; atReport?: boolean };
  const ends: End[] = [
    { name: '(a) a stored RELAUNCHED report', atReport: true, end: async (m) => { await send(m, [dark(m, { repair: 'RELAUNCHED', attempt: 1 })]); } },
    { name: '(b) a newer stored report that shows an agent', atReport: true, end: async (m) => { await send(m, [{ worker: kit.id, status: 'busy', prompt: 'not_empty', reason: null, lastTurnAt: at(m), checkedAt: at(m) }]); } },
    {
      name: '(c) activity of the live session after the episode began',
      end: async (m) => { await db.session.update({ where: { id: kitSession.id }, data: { updatedAt: at(m) } }); },
    },
    {
      name: '(d) the session ends',
      end: async (m) => { await db.session.update({ where: { id: kitSession.id }, data: { endedAt: at(m) } }); },
      restore: async (m) => {
        kitSession = await db.session.create({ data: { id: generateId(), userId: holder.id, workerId: kit.id, type: 'DEVELOPER', startedAt: at(m), updatedAt: at(m) }, select: { id: true } });
      },
    },
    {
      name: '(d) the worker is PENDING as PAUSED',
      end: async (m) => { await db.workerWakeSettings.upsert({ where: { workerId: kit.id }, create: { workerId: kit.id, pausedUntil: at(m + 10_000) }, update: { pausedUntil: at(m + 10_000) } }); },
      restore: async () => { await db.workerWakeSettings.update({ where: { workerId: kit.id }, data: { pausedUntil: null } }); },
    },
    {
      name: '(d) the worker is retired',
      end: async (m) => { await db.worker.update({ where: { id: kit.id }, data: { retiredAt: at(m) } }); },
    },
  ];

  for (const e of ends) {
    it(`${e.name}, before the raise: no alarm follows`, async () => {
      await send(0, [refused(0)]);
      await e.end(30);
      await tick(31);
      await tick(61);
      await tick(200);
      expect(await alarms()).toEqual([]);
    });

    it(`${e.name}, after the raise: out of effect, escalationEndedAt set, no further wake`, async () => {
      await send(0, [refused(0)]);
      await tick(61);
      const [a] = await alarms();
      await e.end(90);
      await tick(91);
      await tick(200);
      const rows = await scheduleOf(a.id);
      expect(rows[1].wokenAt).toBeNull();
      expect(rows[1].endedAt).not.toBeNull();
      // The row itself, not the stream read: that read serves only transactions below the snapshot xmin (#4098), so a
      // concurrent transaction elsewhere on a shared database can make it lag behind this commit.
      const row = await db.agentTeamEvent.findUniqueOrThrow({ where: { id: a.id } });
      expect(await E.escalationEndedAt(row, {}, ctx(manager.id))).toEqual(at(e.atReport ? 90 : 91));
      expect((await db.agentTeamEvent.findUniqueOrThrow({ where: { id: a.id } })).acknowledgedAt).toBeNull();
    });
  }

  it('(d) the App is uninstalled: the episode ends and no alarm follows', async () => {
    await send(0, [refused(0)]);
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: at(30) } });
    await tick(31);
    const [ep] = await db.relaunchStuckEpisode.findMany({ where: { workerId: kit.id } });
    expect(ep.endedAt).toEqual(at(31));
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: null } });
    await tick(200);
    expect(await alarms()).toEqual([]);
  });

  it('a later refusal starts a new episode that alarms after a new full limit', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    await send(90, [dark(90, { repair: 'RELAUNCHED', attempt: 1 })]);
    await send(100, [failed(100)]);
    await tick(159);
    expect(await alarms()).toHaveLength(1);
    await tick(161);
    const all = await alarms();
    expect(all).toHaveLength(2);
    expect(all[1].payload).toEqual({ repair: 'RELAUNCH_FAILED', repairReason: 'TIMEOUT', limitMinutes: 60 });
  });
});

describe('acceptance 7: what leaves the episode open', () => {
  it('a dark report with no repair, and a refused stale report, leave it open', async () => {
    await send(0, [refused(0)]);
    await send(10, [dark(10)]);
    const stale = await send(20, [dark(5, { repair: 'RELAUNCHED', attempt: 1 })]);
    expect(stale.refused).toEqual([{ worker: kit.id, code: 'TERMINAL_REPORT_STALE' }]);
    await tick(61);
    expect(await alarms()).toHaveLength(1);
  });

  it('a second refusal with another reason does not move the clock', async () => {
    await send(0, [refused(0)]);
    await send(30, [failed(30, 'LAUNCH_EXIT_NONZERO', 2)]);
    await tick(61);
    const [a, ...rest] = await alarms();
    expect(rest).toEqual([]);
    // The payload is the latest stored stay-down outcome when the alarm is raised.
    expect(a.payload).toEqual({ repair: 'RELAUNCH_FAILED', repairReason: 'LAUNCH_EXIT_NONZERO', limitMinutes: 60 });
  });
});

describe('acceptance 8: the per-App limit', () => {
  const set = (v: unknown, c: Context = ctx(manager.id)) =>
    M.setAgentTaskStallSchedule({}, { appRef: app.id, input: { relaunchAlarmMinutes: v } }, c);
  const read = () => Q.agentTaskStallSchedule({}, { appRef: app.id }, ctx(manager.id));

  it('default 60; 1 and 10080 accepted; null resets', async () => {
    expect((await read()).relaunchAlarmMinutes).toBe(60);
    expect((await set(1)).relaunchAlarmMinutes).toBe(1);
    expect((await set(10_080)).relaunchAlarmMinutes).toBe(10_080);
    expect((await set(null)).relaunchAlarmMinutes).toBe(60);
  });

  it('0, 10081 and a fraction are refused with nothing written', async () => {
    await set(30);
    for (const v of [0, 10_081, 1.5]) expect(await code(set(v)), String(v)).toBe('BAD_USER_INPUT');
    expect((await read()).relaunchAlarmMinutes).toBe(30);
  });

  it('a participant who does not manage the App, and a host key, are refused with nothing written', async () => {
    expect(await code(set(5, ctx(member.id)))).toBe('APP_MANAGER_REQUIRED');
    expect(await code(set(5, keyCtx()))).toBe('APP_NOT_FOUND'); // a host key is no participant: the App answers as one it cannot see (the exact code, #5867);
    expect((await read()).relaunchAlarmMinutes).toBe(60);
    expect(await db.agentTaskStallSchedule.count({ where: { appId: app.id } })).toBe(0);
  });

  it("a manager's lower limit raises an open episode at the next pass, and the alarm climbs at its own interval", async () => {
    await send(0, [refused(0)]);
    await tick(20);
    expect(await alarms()).toEqual([]);
    vi.setSystemTime(at(25));
    await set(15);
    await tick(26);
    const [a] = await alarms();
    expect(a.payload).toMatchObject({ limitMinutes: 15 });
    // A raised alarm keeps the interval it was raised with.
    await set(null);
    expect((await scheduleOf(a.id)).map((r) => r.dueAt.getTime())).toEqual([at(26).getTime(), at(41).getTime()]);
  });
});

describe('acceptance 9: who sees what', () => {
  it('a reader without access to the worker internals sees the alarm without repair and repairReason', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    const [a] = await alarms();
    expect(await E.payload(a, {}, ctx(manager.id))).toEqual({ repair: 'RELAUNCH_REFUSED', repairReason: 'NO_LAUNCHER_PROFILE', limitMinutes: 60 });
    const spy = vi.spyOn(workerGate, 'maySeeWorkerInternals').mockResolvedValue(false);
    try {
      expect(await E.payload(a, {}, ctx(member.id))).toEqual({ limitMinutes: 60 });
    } finally {
      spy.mockRestore();
    }
  });

  it('another tenant sees nothing', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    expect(await alarms()).toHaveLength(1);
    const outsider = await db.user.create({ data: { githubId: 79_000_000 + Math.floor(Math.random() * 999_999), githubUsername: `rs-out-${generateId()}`, roles: ['READER'] }, select: { id: true } });
    expect(await code(readEvents(ctx(outsider.id)))).not.toBe('OK');
  });
});

describe('acceptance 10 (hold): the #4247 notice is unchanged, and the alarm posts no chat line of its own', () => {
  it('one notice for the refusal, none for the alarm', async () => {
    await send(0, [refused(0)]);
    await send(10, [refused(10, 'NO_LAUNCHER_PROFILE', 2)]);
    await tick(61);
    await tick(200);
    const all = await posts();
    expect(all).toHaveLength(1);
    expect(all[0].content).toMatch(/^Kit is dark on Orca One and was not relaunched \(attempt 1\): .+\.$/);
  });
});

describe('#5867 pins: the limit boundary', () => {
  it('an episode open exactly `limit` minutes raises nothing; one millisecond more raises it', async () => {
    await send(0, [refused(0)]);
    await taskStallTick(db, at(60));
    expect(await alarms()).toEqual([]);
    await taskStallTick(db, new Date(at(60).getTime() + 1));
    expect(await alarms()).toHaveLength(1);
  });
});

describe('#5867 pins: raise() re-judges under its lock', () => {
  it('an episode ended after the pass read it raises nothing', async () => {
    await send(0, [refused(0)]);
    const seam = withSeam('relaunchStuckEpisode', 'findMany', async () => {
      await db.relaunchStuckEpisode.updateMany({ where: { workerId: kit.id, endedAt: null }, data: { endedAt: at(30) } });
    });
    expect(await evaluateRelaunchStuck(seam, at(61))).toEqual([]);
    expect(await alarms()).toEqual([]);
  });

  it('an App uninstalled after the pass read its episodes raises nothing', async () => {
    await send(0, [refused(0)]);
    const seam = withSeam('relaunchStuckEpisode', 'findMany', async () => {
      await db.app.update({ where: { id: app.id }, data: { uninstalledAt: at(30) } });
    });
    expect(await evaluateRelaunchStuck(seam, at(61))).toEqual([]);
    expect(await alarms()).toEqual([]);
  });

  it('a limit changed after the pass read it is the limit the alarm and its wake step carry', async () => {
    await send(0, [refused(0)]);
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      await db.agentTaskStallSchedule.upsert({ where: { appId: app.id }, create: { appId: app.id, relaunchAlarmMinutes: 80 }, update: { relaunchAlarmMinutes: 80 } });
    });
    const [id] = await evaluateRelaunchStuck(seam, at(90));
    expect(id).toBeTruthy();
    expect((await db.agentTaskStallSchedule.findUniqueOrThrow({ where: { appId: app.id } })).relaunchAlarmMinutes).toBe(80); // the seam fired
    const [a] = await alarms();
    expect(a.payload).toEqual({ repair: 'RELAUNCH_REFUSED', repairReason: 'NO_LAUNCHER_PROFILE', limitMinutes: 80 });
    expect((await scheduleOf(a.id)).map((r) => r.dueAt.getTime())).toEqual([at(90).getTime(), at(170).getTime()]);
  });
});

describe('#5867 pins: the limit raised after the pass read it', () => {
  it('a limit raised after the pass read it, so the episode is no longer past it, raises nothing this pass', async () => {
    await send(0, [refused(0)]);
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      await db.agentTaskStallSchedule.upsert({ where: { appId: app.id }, create: { appId: app.id, relaunchAlarmMinutes: 120 }, update: { relaunchAlarmMinutes: 120 } });
    });
    expect(await evaluateRelaunchStuck(seam, at(90))).toEqual([]);
    expect((await db.agentTaskStallSchedule.findUniqueOrThrow({ where: { appId: app.id } })).relaunchAlarmMinutes).toBe(120); // the seam fired
    expect(await alarms()).toEqual([]);
    // The next pass reads 120, and raises past it, with that limit.
    expect(await evaluateRelaunchStuck(db, at(121))).toHaveLength(1);
    expect((await alarms())[0].payload).toMatchObject({ limitMinutes: 120 });
  });
});

describe('#5867 pins: the episode write never costs the host its report', () => {
  // Per-run names: parallel test runs each have their own database, but a leftover from a crashed run must never collide.
  const FN = `zz_relaunch_stuck_failure_${randomBytes(4).toString('hex')}`;
  const failTheWrite = async (sqlstate?: string) => {
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced'${sqlstate ? ` USING ERRCODE = '${sqlstate}'` : ''}; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER ${FN} BEFORE INSERT ON relaunch_stuck_episodes FOR EACH ROW EXECUTE FUNCTION ${FN}()`);
  };
  const restore = async () => {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${FN} ON relaunch_stuck_episodes`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${FN}()`);
  };

  it('a failing episode write leaves the terminal report stored and answered OK, opens no episode, and says so (ids and the error class only)', async () => {
    await failTheWrite();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = await send(0, [refused(0), { worker: boss.id, status: 'busy', prompt: 'not_empty', reason: null, lastTurnAt: at(0), checkedAt: at(0) }]);
      expect(r.refused).toEqual([]);
      expect(r.stored.map((x: { id: string }) => x.id).sort()).toEqual([kit.id, boss.id].sort());
      expect((await db.worker.findUniqueOrThrow({ where: { id: kit.id } })).terminal).toMatchObject({ repair: 'RELAUNCH_REFUSED' });
      expect(await db.relaunchStuckEpisode.count()).toBe(0);
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('relaunch_stuck.note_failed'));
      expect(lines).toHaveLength(1);
      const logged = JSON.parse(lines[0]);
      expect(logged).toMatchObject({ event: 'relaunch_stuck.note_failed', appId: app.id, workerId: kit.id });
      expect(Object.keys(logged).sort()).toEqual(['appId', 'code', 'error', 'event', 'workerId']); // never the message, which can carry row values
    } finally {
      warn.mockRestore();
      await restore();
    }
  });

  // A serialization conflict (or a deadlock, or a timeout) is not the episode row's fault: the savepoint must not swallow it,
  // or nothing retries and the episode is never opened (#5933 BLIND F1). It propagates, and the host's report is retried whole.
  it.each([['40001'], ['40P01'], ['55P03'], ['57014']])('a transient failure (SQLSTATE %s) in the episode write is NOT swallowed: the report is not stored, no episode', async (sqlstate) => {
    await failTheWrite(sqlstate);
    try {
      // The error is the episode write's own (the trigger's message), not a different failure further on.
      await expect(send(0, [refused(0)])).rejects.toMatchObject({ message: expect.stringMatching(/forced/) });
      expect((await db.worker.findUniqueOrThrow({ where: { id: kit.id } })).terminal).toBeNull();
      expect(await db.relaunchStuckEpisode.count()).toBe(0);
    } finally {
      await restore();
    }
  });

  const report = { status: 'dark', repair: 'RELAUNCH_REFUSED', repairReason: 'NO_LAUNCHER_PROFILE' satisfies (typeof RELAUNCH_REFUSED_REASONS)[number] };
  const note = (tx: Prisma.TransactionClient) => noteRelaunchReport(tx, { appId: app.id, workerId: kit.id, report, now: at(0) });

  // Green on main by design (it pins existing behaviour); its proof is the mutant: moving the rollback after the throw, or
  // deleting it, leaves the transaction aborted and the follow-up statement fails (25P02).
  it.each([['40001'], ['40P01']])('a transient failure (SQLSTATE %s): the rolled-back savepoint leaves the transaction usable for the caller', async (sqlstate) => {
    await failTheWrite(sqlstate);
    try {
      await db.$transaction(async (tx) => {
        await expect(note(tx)).rejects.toMatchObject({ message: expect.stringMatching(/forced/) });
        await expect(tx.$queryRawUnsafe('SELECT 1 AS one')).resolves.toEqual([{ one: 1 }]);
      });
    } finally {
      await restore();
    }
  });

  // #6002. The caller lets errors abort the transaction, so these pins invoke the note directly inside their own.
  // The spy proves the fault was injected; matching the propagated write error alone could otherwise pass vacuously.
  const failingRollback = (tx: Prisma.TransactionClient, rollbackError: Error, intercepted: () => void): Prisma.TransactionClient => new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop === '$executeRawUnsafe') return (query: string, ...params: unknown[]) => {
        if (query === 'ROLLBACK TO SAVEPOINT relaunch_stuck_note') {
          intercepted();
          return Promise.reject(rollbackError);
        }
        return target.$executeRawUnsafe(query, ...params);
      };
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  // (a) red on main (swallowed there). The rollback itself fails on a non-transient failure: the savepoint confined
  // nothing, so the ORIGINAL error propagates and no `note_failed` line says the report was kept.
  it('a non-transient failure whose rollback also fails propagates the ORIGINAL error and logs no note_failed line', async () => {
    await failTheWrite();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const intercepted = vi.fn();
    try {
      await expect(db.$transaction((tx) => note(failingRollback(tx, new Error('rollback failed'), intercepted)))).rejects.toMatchObject({ message: expect.stringMatching(/forced/) });
      expect(intercepted).toHaveBeenCalledOnce();
      expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('relaunch_stuck.note_failed'))).toEqual([]);
    } finally {
      warn.mockRestore();
      await restore();
    }
  });

  // (b) a transient failure whose rollback also fails: the original transient error still reaches the caller (the
  // rollback failure is swallowed there). Mutant: dropping the catch makes the rollback's own error win.
  it('a transient failure whose rollback also fails still delivers the ORIGINAL transient error', async () => {
    await failTheWrite('40001');
    const intercepted = vi.fn();
    try {
      await expect(db.$transaction((tx) => note(failingRollback(tx, new Error('rollback failed'), intercepted)))).rejects.toMatchObject({ message: expect.stringMatching(/forced/) });
      expect(intercepted).toHaveBeenCalledOnce();
    } finally {
      await restore();
    }
  });
});

describe('#5867 pins: the rest of the review list', () => {
  it('an empty chain raises the alarm with the warning, and wakes no one', async () => {
    await db.worker.update({ where: { id: kit.id }, data: { reportsToWorkerId: null } });
    await db.orgMember.deleteMany({ where: { organizationId: org.id } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await send(0, [refused(0)]);
      await tick(61);
      const [a, ...rest] = await alarms();
      expect(rest).toEqual([]);
      expect(a.chain).toEqual([]);
      expect(await scheduleOf(a.id)).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0][0]))).toEqual({ event: 'relaunch_stuck.chain_empty', appId: app.id, workerId: kit.id, eventId: a.id });
      for (const w of [mara, boss]) expect((await pendingTaskWakes(db, [w.id], at(62))).get(w.id)).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('a stay-down report after the raise neither moves the episode clock nor raises a second alarm', async () => {
    await send(0, [refused(0)]);
    await tick(61);
    const [first] = await alarms();
    await send(90, [failed(90, 'LAUNCH_EXIT_NONZERO', 2)]);
    await tick(91);
    await tick(300);
    const all = await alarms();
    expect(all.map((a) => a.id)).toEqual([first.id]);
    expect(all[0].payload).toEqual({ repair: 'RELAUNCH_REFUSED', repairReason: 'NO_LAUNCHER_PROFILE', limitMinutes: 60 }); // as raised
    const [ep] = await db.relaunchStuckEpisode.findMany({ where: { workerId: kit.id } });
    expect(ep.openedAt).toEqual(at(0));
    expect(ep.endedAt).toBeNull();
  });
});

/** A promise and its resolver, so a test can hold a transaction open until it says so. */
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { open, opened };
};
/** Wait until a backend of this test database is blocked on a row lock in a statement that matches `like`. */
const untilLockWait = async (like: string) => {
  for (let i = 0; i < 400; i++) {
    const rows = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${like}`;
    if (rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no backend waited on a lock for ${like}`);
};
const openEpisode = () => db.relaunchStuckEpisode.findFirstOrThrow({ where: { workerId: kit.id }, orderBy: { openedAt: 'desc' } });

describe('#5893 the raise accounts for the worker session activity committed before it decides', () => {
  it('ordered: a heartbeat that commits after the pass scanned activity and before the raise stops the raise, ends the episode and schedules no wake', async () => {
    await send(0, [refused(0)]);
    let fired = false;
    // The pass's first schedule read follows endCleared's activity scan and precedes raise().
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      vi.setSystemTime(at(60));
      expect(await touchLiveSession(db, kitSession.id)).toEqual(at(60)); // the real writer, committed
      fired = true;
    });
    const raised = await evaluateRelaunchStuck(seam, at(61));
    expect(fired).toBe(true);
    expect(raised).toEqual([]);
    expect(await alarms()).toEqual([]);
    expect(await db.agentTeamAlarmSchedule.count({ where: { event: { appId: app.id } } })).toBe(0);
    const ep = await openEpisode();
    expect(ep.endedAt).toEqual(at(61)); // ended by the raise that saw the activity, so no later pass can raise for it
    expect(ep.eventId).toBeNull();
    await tick(200);
    expect(await alarms()).toEqual([]);
  });

  it('concurrent, writer in flight: a writer holding the worker fence when the raise inserts its alarm stops the raise, and may still write the session row (no cycle)', async () => {
    await send(0, [refused(0)]);
    const release = gate();
    const fenced = gate();
    let writer: Promise<unknown> | undefined;
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      vi.setSystemTime(at(60));
      writer = db.$transaction(async (tx) => {
        // A counted usage event takes the worker fence (#1162) first, then the same transaction writes the session row.
        await tx.usageEvent.create({ data: { id: generateId(), type: 'node_read', sessionId: kitSession.id, userId: holder.id, countsAsActivity: true, createdAt: at(60) } as never });
        fenced.open();
        await release.opened; // uncommitted until the raise waits on the fence
        expect(await touchLiveSession(tx as never, kitSession.id)).toEqual(at(60));
      }, { timeout: 20_000 });
      await fenced.opened;
    });
    const error = vi.spyOn(console, 'error');
    let raised: string[];
    try {
      const pass = evaluateRelaunchStuck(seam, at(61));
      try {
        await untilLockWait('%INSERT INTO agent_team_events%');
      } finally {
        release.open();
      }
      await writer; // the writer's own activity commits: the raise holds no session lock it could wait on
      raised = await pass;
      expect(error).not.toHaveBeenCalled(); // a conflict is a quiet "not this pass", never a failed raise
    } finally {
      error.mockRestore();
    }
    expect(raised).toEqual([]);
    expect(await alarms()).toEqual([]);
    expect((await openEpisode()).eventId).toBeNull();
    await tick(62); // the committed activity ends the episode in the next pass
    await tick(200);
    expect(await alarms()).toEqual([]);
    expect((await openEpisode()).endedAt).toEqual(at(62));
  });

  it('concurrent, heartbeat in flight: a heartbeat UPDATE (no fence) holding the session row when the raise takes its last lock stops the raise quietly (55P03); the next pass ends the episode', async () => {
    await send(0, [refused(0)]);
    const release = gate();
    const updated = gate();
    let writer: Promise<unknown> | undefined;
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      vi.setSystemTime(at(60));
      writer = db.$transaction(async (tx) => {
        expect(await touchLiveSession(tx as never, kitSession.id)).toEqual(at(60));
        updated.open();
        await release.opened; // uncommitted until the raise has decided
      }, { timeout: 20_000 });
      await updated.opened;
    });
    const error = vi.spyOn(console, 'error');
    let raised: string[];
    try {
      raised = await evaluateRelaunchStuck(seam, at(61)).finally(() => release.open());
      await writer;
      expect(error).not.toHaveBeenCalled(); // a refused lock is a quiet "not this pass", never a failed raise
    } finally {
      error.mockRestore();
    }
    expect(raised).toEqual([]);
    expect(await alarms()).toEqual([]);
    expect((await openEpisode()).eventId).toBeNull();
    await tick(62); // the committed heartbeat ends the episode in the next pass
    await tick(200);
    expect(await alarms()).toEqual([]);
    expect((await openEpisode()).endedAt).toEqual(at(62));
  });

  it('the guard the raise relies on: the #1162 worker fence fires on every INSERT of a session (by worker) and of a usage event (by session)', async () => {
    // #6036 BLIND: the new-row half of the #5893 guard is not in relaunchStuck.ts but in this trigger, which upserts the
    // worker's worker_reference_fences tuple the raise's alarm insert also upserts. It is on the TABLE, so it covers every
    // writer; an UPDATE fences only a reference it changes, which is why a heartbeat needs the final session lock.
    const rows = await db.$queryRaw<{ table: string; def: string }[]>`
      SELECT c.relname AS "table", pg_get_triggerdef(t.oid) AS def
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'worker_reference_fence_1162' AND c.relname IN ('sessions', 'usage_events', 'agent_team_events') AND NOT t.tgisinternal
      ORDER BY 1`;
    const def = (table: string) => rows.find((r) => r.table === table)?.def ?? '';
    for (const table of ['sessions', 'usage_events', 'agent_team_events']) {
      expect(def(table), table).toMatch(/AFTER INSERT OR UPDATE ON public\.\w+ FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162\(/);
    }
    expect(def('sessions')).toContain("'w:$.worker_id'");
    expect(def('usage_events')).toContain("'s:$.session_id'");
    expect(def('agent_team_events')).toContain("'w:$.subject_worker_id'");
    const fn = await db.$queryRaw<{ src: string }[]>`SELECT prosrc AS src FROM pg_proc WHERE proname = 'worker_reference_fence_1162'`;
    expect(fn[0].src).toMatch(/INSERT INTO worker_reference_fences\(subject_id\) VALUES \(worker_ref\)\s+ON CONFLICT \(subject_id\) DO UPDATE SET version/);
  });

  it('the guard the raise relies on, by behaviour: a new session, a usage event naming the session and the raised alarm each bump the SAME fence row, the worker\'s', async () => {
    // #6036 BLIND delta: the catalog pin above shows the trigger exists; this shows what it does. Each write is one
    // committed statement; the row is keyed by the worker id the raise's alarm names as its subject.
    const version = async () =>
      (await db.$queryRaw<{ v: bigint | number }[]>`SELECT version AS v FROM worker_reference_fences WHERE subject_id = ${kit.id}`)[0]?.v;
    await send(0, [refused(0)]);
    const v0 = Number((await version()) ?? 0);
    const other = await db.session.create({ data: { id: generateId(), userId: holder.id, workerId: kit.id, type: 'DEVELOPER', startedAt: at(1), updatedAt: at(1) }, select: { id: true } });
    const v1 = Number(await version());
    expect(v1).toBeGreaterThan(v0); // a new session of the worker
    await db.usageEvent.create({ data: { id: generateId(), type: 'node_read', sessionId: other.id, userId: holder.id, countsAsActivity: false, createdAt: at(1) } as never });
    const v2 = Number(await version());
    expect(v2).toBeGreaterThan(v1); // a usage event resolves its session to the worker
    await db.session.update({ where: { id: other.id }, data: { endedAt: at(2) } }); // end it, so the raise is not stopped by it
    expect(Number(await version())).toBe(v2); // an UPDATE that changes no reference takes no fence: hence the final session lock
    await db.session.update({ where: { id: kitSession.id }, data: { updatedAt: at(0) } });
    expect(Number(await version())).toBe(v2); // the heartbeat shape, likewise
    const raised = await evaluateRelaunchStuck(db, at(61));
    expect(raised).toHaveLength(1);
    expect((await alarms()).find((a) => a.id === raised[0])?.subjectWorkerId).toBe(kit.id);
    expect(Number(await version())).toBeGreaterThan(v2); // the alarm insert fences the same row
  });

  it('concurrent, writer committed during the raise: a heartbeat that commits after the raise began, before it decides, stops the raise', async () => {
    await send(0, [refused(0)]);
    const ep = await openEpisode();
    // A blocker holds the episode row, so the raise has taken its snapshot (the App's FOR SHARE) and waits on the row.
    const release = gate();
    const held = gate();
    const blocker = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM relaunch_stuck_episodes WHERE id = ${ep.id} FOR UPDATE`;
      held.open();
      await release.opened;
    }, { timeout: 20_000 });
    await held.opened;
    const error = vi.spyOn(console, 'error');
    try {
      const pass = evaluateRelaunchStuck(db, at(61));
      try {
        await untilLockWait('%FROM relaunch_stuck_episodes%FOR UPDATE%');
        vi.setSystemTime(at(60));
        expect(await touchLiveSession(db, kitSession.id)).toEqual(at(60)); // committed while the raise waits
      } finally {
        release.open();
        await blocker;
      }
      expect(await pass).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
    expect(await alarms()).toEqual([]);
    await tick(62);
    await tick(200);
    expect(await alarms()).toEqual([]);
  });

  it('activity no later than the episode start does not stop the raise', async () => {
    await send(0, [refused(0)]);
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      await db.session.update({ where: { id: kitSession.id }, data: { updatedAt: at(0) } });
    });
    const raised = await evaluateRelaunchStuck(seam, at(61));
    expect(raised).toHaveLength(1);
    expect((await alarms()).map((a) => a.id)).toEqual(raised);
  });

  it('ordered: a NEW session of the worker committed before the raise reads stops the raise (the recheck reads rows, not only the ones it can lock)', async () => {
    await send(0, [refused(0)]);
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      await db.session.create({ data: { id: generateId(), userId: holder.id, workerId: kit.id, type: 'DEVELOPER', startedAt: at(60), updatedAt: at(60) } });
    });
    expect(await evaluateRelaunchStuck(seam, at(61))).toEqual([]);
    expect(await alarms()).toEqual([]);
    expect((await openEpisode()).endedAt).toEqual(at(61));
  });

  it('ordered: a counted usage event of the open session committed before the raise reads stops the raise', async () => {
    await send(0, [refused(0)]);
    const seam = withSeam('agentTaskStallSchedule', 'findUnique', async () => {
      await db.usageEvent.create({ data: { id: generateId(), type: 'node_read', sessionId: kitSession.id, userId: holder.id, countsAsActivity: true, createdAt: at(60) } as never });
    });
    expect(await evaluateRelaunchStuck(seam, at(61))).toEqual([]);
    expect(await alarms()).toEqual([]);
    expect((await openEpisode()).endedAt).toEqual(at(61));
  });

  for (const [what, write] of [
    ['a new session of the worker', () => db.session.create({ data: { id: generateId(), userId: holder.id, workerId: kit.id, type: 'DEVELOPER', startedAt: at(60), updatedAt: at(60) } })],
    ['a counted usage event of the open session', () => db.usageEvent.create({ data: { id: generateId(), type: 'node_read', sessionId: kitSession.id, userId: holder.id, countsAsActivity: true, createdAt: at(60) } as never })],
  ] as const) {
    it(`concurrent: ${what} committed AFTER the raise took its snapshot stops the raise (the #1162 worker fence), and the next pass ends the episode`, async () => {
      await send(0, [refused(0)]);
      const ep = await openEpisode();
      const release = gate();
      const held = gate();
      const blocker = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM relaunch_stuck_episodes WHERE id = ${ep.id} FOR UPDATE`;
        held.open();
        await release.opened;
      }, { timeout: 20_000 });
      await held.opened;
      const error = vi.spyOn(console, 'error');
      try {
        const pass = evaluateRelaunchStuck(db, at(61));
        try {
          await untilLockWait('%FROM relaunch_stuck_episodes%FOR UPDATE%');
          await write(); // committed while the raise waits, invisible to its snapshot
        } finally {
          release.open();
          await blocker;
        }
        expect(await pass).toEqual([]);
        expect(error).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
      expect(await alarms()).toEqual([]);
      await tick(62);
      await tick(200);
      expect(await alarms()).toEqual([]);
      expect((await openEpisode()).endedAt).toEqual(at(62));
    });
  }
});

describe('#5893 (folds the #5881 blind P3) two passes race to raise the first alarm', () => {
  it('both reach the raise for an overdue episode with no alarm: one event, one wake schedule', async () => {
    await send(0, [refused(0)]);
    const both = gate();
    let arrived = 0;
    const barrier = async () => {
      arrived += 1;
      if (arrived === 2) both.open();
      await both.opened;
    };
    const [a, b] = await Promise.all([
      evaluateRelaunchStuck(withSeam('agentTaskStallSchedule', 'findUnique', barrier), at(61)),
      evaluateRelaunchStuck(withSeam('agentTaskStallSchedule', 'findUnique', barrier), at(61)),
    ]);
    expect(arrived).toBe(2);
    const raised = [...a, ...b];
    expect(raised).toHaveLength(1);
    const all = await alarms();
    expect(all.map((x) => x.id)).toEqual(raised);
    expect((await scheduleOf(raised[0])).map((r) => r.chainIndex)).toEqual([0, 1]);
    expect(await db.agentTeamAlarmSchedule.count({ where: { event: { appId: app.id } } })).toBe(2);
    expect((await openEpisode()).eventId).toBe(raised[0]);
  });
});

describe('the episode CHECK follows the closed reason sets', () => {
  // A reason the host may send but the CHECK refuses would fail the whole terminal report's transaction; a new code in
  // workerTerminal.ts must land in prisma/relaunch-stuck-invariants.sql (and a migration) with it.
  it('admits exactly the refused and failed reasons that open an episode', () => {
    const sql = readFileSync(new URL('../../../../../prisma/relaunch-stuck-invariants.sql', import.meta.url), 'utf8');
    const listOf = (repair: string) => {
      const m = sql.match(new RegExp(`repair = '${repair}' AND repair_reason IN \\(([^)]*)\\)`));
      return (m?.[1] ?? '').split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean).sort();
    };
    expect(listOf('RELAUNCH_REFUSED')).toEqual(RELAUNCH_REFUSED_REASONS.filter((r) => !CHOSEN_STATE_REASONS.has(r)).sort());
    expect(listOf('RELAUNCH_FAILED')).toEqual(RELAUNCH_FAILED_REASONS.filter((r) => !CHOSEN_STATE_REASONS.has(r)).sort());
  });
});
