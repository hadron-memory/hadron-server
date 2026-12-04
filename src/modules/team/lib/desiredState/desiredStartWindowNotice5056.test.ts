/**
 * #5056 — the already-running guard's derived freshness window keeps NO cap, and a window over the notice threshold
 * is made visible (Holger's ruling, option C:
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:decisions:2026-11-25-holger-ruling-server-5056-terminal-fresh-cap).
 *
 * Behavior unchanged: `derivedTerminalFreshMs` returns what it returned before in every input combination, and the
 * guard decides the same. What is new is ONE warn line per App and host while its derived window is over
 * `TERMINAL_FRESH_NOTICE_MS` (an hour), naming the App, the host, the poll interval, the check-ins and the window.
 *
 * Cast as in desiredStartAlreadyRunning4933.test.ts (Kit, LONG_LIVED, held by Bo, registered on orca1 with a worktree;
 * sweep APPLY; poll interval 600 s, default 3 check-ins: a 30-minute window).
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { declareAllStopLanes } from '../../../../shared/test/stopLanes.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import {
  derivedTerminalFreshMs, resetDesiredStartStateLog, startDesiredWorkers, START_FAILURE_WINDOW_MS, TERMINAL_FRESH_NOTICE_MS,
} from './desiredStart.js';
import { joinHostForKey } from '../../test/agentTeamHost.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const keyCtx = (k: { id: string }): Context => ({ db, appId: app.id, appKeyId: k.id, roles: [] }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let bo: { id: string };
let app: { id: string };
let kit: { id: string };
let warn: MockInstance<(...data: unknown[]) => void>;

const NOTICE = '[desired-start] a derived terminal-fresh window is over the notice threshold (window over threshold)';
const notices = () => warn.mock.calls.filter((c) => c[0] === NOTICE);
const starts = () => db.hostOperation.findMany({ where: { workerId: kit.id, type: 'worker.start' } });
const tick = () => startDesiredWorkers(db, new Date());
const win = () => derivedTerminalFreshMs(db, app.id, { host: { id: 'orca1' } });
const poll = (seconds: number) => db.$executeRaw`UPDATE host_registrations SET poll_interval_seconds = ${seconds} WHERE app_id = ${app.id} AND host_id = 'orca1'`;
const checkIns = (n: number) => db.agentTaskStallSchedule.upsert({ where: { appId: app.id }, create: { appId: app.id, hostLapseCheckIns: n }, update: { hostLapseCheckIns: n } });

/** Kit's stored terminal report from orca1: an idle agent, reported `ageMs` ago. */
async function report(ageMs: number) {
  const at = new Date(Date.now() - ageMs).toISOString();
  await db.worker.update({
    where: { id: kit.id },
    data: { terminal: { host: { id: 'orca1', label: 'Orca 1' }, status: 'idle', prompt: 'empty', reason: null, lastTurnAt: null, checkedAt: at, reportedAt: at } },
  });
}

beforeEach(async () => {
  resetDesiredStartStateLog();
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { id: generateId(), name: 'S-5056', urn: `s-5056-${n}.example` }, select: { id: true, urn: true } });
  const u = (k: number, name: string) =>
    db.user.create({ data: { id: generateId(), githubId: 50_560_000 + k * 1000 + (n % 1000), githubUsername: `s-5056-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  admin = await u(1, 'admin');
  bo = await u(2, 'bo');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const longAgent = (await M.createAgent({}, { orgRef: org.id, name: 'Coordinator' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: bo.id, role: 'member' } });
  const w = (name: string, extra: Record<string, unknown> = {}) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: longAgent, name, slug: name.toLowerCase(), ...extra }, select: { id: true } });
  const ada = await w('Ada');
  kit = await w('Kit', { heldByUserId: bo.id, heldAt: new Date(), reportsToWorkerId: ada.id });
  const orca1 = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd', label: 'orca1' }, select: { id: true } });
  await joinHostForKey(db, orca1.id, 'orca1');
  await M.grantAppKeyScope({}, { id: orca1.id, scope: 'host:operate', hostId: 'orca1' }, ctx(admin.id));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 600, workers: [
    { worker: kit.id, family: 'claude', worktrees: ['hadron-server/kit'] },
  ] } }, keyCtx(orca1));
  await declareAllStopLanes(db, app.id);
  await M.setAppSweepMode({}, { appRef: app.id, mode: 'APPLY' }, ctx(admin.id));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

describe('#5056: the derived window keeps no cap; a window over the notice threshold is logged', () => {
  it('the threshold is the start-failure window, an hour (the ruling\'s "e.g. 1 h")', () => {
    expect(TERMINAL_FRESH_NOTICE_MS).toBe(START_FAILURE_WINDOW_MS);
    expect(TERMINAL_FRESH_NOTICE_MS).toBe(60 * 60_000);
  });

  it('over the threshold (1300 s x 3 = 65 minutes): the window is returned uncapped and ONE line names App, host, poll, check-ins and window', async () => {
    await poll(1300);
    expect(await win()).toBe(65 * 60_000);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]![1]).toEqual({
      appId: app.id, hostId: 'orca1', pollIntervalSeconds: 1300, checkIns: 3, derivedMs: 65 * 60_000, thresholdMs: 60 * 60_000,
    });
  });

  it('the App\'s own check-ins are the ones named (600 s x 7 = 70 minutes)', async () => {
    await checkIns(7);
    expect(await win()).toBe(70 * 60_000);
    expect(notices()[0]![1]).toMatchObject({ pollIntervalSeconds: 600, checkIns: 7, derivedMs: 70 * 60_000 });
  });

  it('the worst case (86400 s x 10, ten days) is still uncapped, and logged', async () => {
    await checkIns(10);
    await poll(86_400);
    expect(await win()).toBe(864_000_000);
    expect(notices()).toHaveLength(1);
  });

  it('under or AT the threshold, nothing is logged (30 minutes; 1200 s x 3 = exactly an hour)', async () => {
    expect(await win()).toBe(30 * 60_000);
    await poll(1200);
    expect(await win()).toBe(60 * 60_000);
    expect(notices()).toHaveLength(0);
  });

  it('once per App and host while the window is unchanged: three reads, one line', async () => {
    await poll(1300);
    await win(); await win(); await win();
    expect(notices()).toHaveLength(1);
  });

  it('a changed window is logged again, and so is a return over the threshold after dropping under it', async () => {
    await poll(1300);
    await win();
    await poll(1400);
    await win();
    expect(notices().map((c) => (c[1] as { derivedMs: number }).derivedMs)).toEqual([65 * 60_000, 70 * 60_000]);
    await poll(600);
    await win();
    await poll(1400);
    await win();
    expect(notices()).toHaveLength(3);
  });

  it('through the pass: a 64-minute-old report under a 65-minute window still holds the worker (no cap), and the line is written', async () => {
    await poll(1300);
    await report(64 * 60_000);
    await tick();
    expect(await starts()).toHaveLength(0);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]![1]).toMatchObject({ appId: app.id, hostId: 'orca1', derivedMs: 65 * 60_000 });
  });

  it('through the pass: a report older than the 65-minute window does not hold the worker (the guard is unchanged)', async () => {
    await poll(1300);
    await report(66 * 60_000);
    await tick();
    expect(await starts()).toHaveLength(1);
  });

  it('through the pass, under the threshold: the guard holds with a fresh report and no line is written', async () => {
    await report(29 * 60_000);
    await tick();
    expect(await starts()).toHaveLength(0);
    expect(notices()).toHaveLength(0);
  });
});
