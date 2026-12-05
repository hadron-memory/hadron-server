/**
 * #5045 (hrn:node:hadronmemory.com:specs:cor:agt:050:34, :21, :23) — the team App's OWN key reads its own App's
 * `teamHealth`, read-only and with no session, as it reads the App's tasks and events (#1755). Everyone a key is not
 * (another App's key, a revoked key, a deleted App or org) gets the answer a missing App gets, byte for byte, so a key
 * learns nothing about an App that is not its own. Participants are unchanged.
 *
 * Gate scope (Xenophon, CHECKED): only the `teamHealth` door changes. The other reads on the shared roster helper
 * (`withRosterAppRead`: teamRoster, saturationAlarmWakeRoles, externalTasksReport, appRoleLists, teamUtilization,
 * teamMetrics) keep refusing an own key, pinned below so a widening of the shared helper cannot pass silently.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * #5932 BLIND (Dara): the revocation race must see THE READ UNDER TEST waiting, not any backend. teamHealth's key arm runs
 * `applyTeamReadStatementBudget` as its first statement, before the anchors (`beforeAnchors`), on the read's own
 * connection; this transparent wrapper records that backend's pid and then applies the real budget unchanged.
 */
const budgetPids = vi.hoisted(() => [] as number[]);
vi.mock('../../../../proj/lib/agentTasks/teamReadBudget.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../proj/lib/agentTasks/teamReadBudget.js')>();
  return {
    ...actual,
    applyTeamReadStatementBudget: async (tx: Parameters<typeof actual.applyTeamReadStatementBudget>[0]) => {
      const [{ pid }] = await (tx as any).$queryRaw`SELECT pg_backend_pid() AS pid` as Array<{ pid: number }>;
      budgetPids.push(pid);
      return actual.applyTeamReadStatementBudget(tx);
    },
  };
});
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { toNaiveUtc } from '../../../lib/sessionActivity.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import { testRunAgentId } from '../../../test/runAgent.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { TEAM_READ_TX_TIMEOUT_MS } from '../../../../proj/lib/agentTasks/teamReadBudget.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { withReadableApp } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { applyTeamReadStatementBudget } from '../../../../proj/lib/agentTasks/teamReadBudget.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { joinHostForKey } from '../../../../team/test/agentTeamHost.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

let member: { id: string };
let stranger: { id: string };
let orgId: string;
let appX: { id: string; urn: string };
let appY: { id: string; urn: string };
let keyX: { id: string };
let keyY: { id: string };
let agentId: string;
let anne: { id: string };

const userCtx = (userId = member.id): Context => ({ db, userId, roles: ['READER'] });
const keyCtx = (extra: Partial<Context> = {}): Context => ({ db, appId: appX.id, appKeyId: keyX.id, roles: [], ...extra });
const keyYCtx = (): Context => ({ db, appId: appY.id, appKeyId: keyY.id, roles: [] });

/** The resolver's refusal as thrown: its message and every extension (not the HTTP response after formatting). */
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    const g = e as GraphQLError;
    return JSON.stringify({ message: g.message, extensions: g.extensions });
  }
  return expect.fail('expected a refusal, got an answer') as never;
}

const health = (appRef: string, ctx: Context) => Q.teamHealth({}, { appRef }, ctx);
/** What a missing App answers this caller. */
const missing = (ctx: Context) => refusal(health(generateId(), ctx));

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'th-org', urn: `th-org-${suffix}.com` } });
  orgId = org.id;
  member = await db.user.create({ data: { id: generateId(), githubId: 95_100 + Math.floor(Math.random() * 1000), githubUsername: `th-${suffix}`, roles: ['READER'] }, select: { id: true } });
  stranger = await db.user.create({ data: { id: generateId(), githubId: 94_100 + Math.floor(Math.random() * 1000), githubUsername: `ths-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: member.id, role: 'ADMIN' } });
  appX = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'X', urn: `${org.urn}:x` } });
  appY = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Y', urn: `${org.urn}:y` } });
  await db.appMember.create({ data: { appId: appX.id, userId: member.id, role: 'member' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer`, visibility: 'ORGANIZATION' } });
  agentId = agent.id;
  await db.appAgent.create({ data: { appId: appX.id, agentId } });
  anne = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: appX.id, agentId, name: 'Anne', slug: 'anne', role: 'coordinator' }, select: { id: true } });
  keyX = await db.appKey.create({ data: { id: generateId(), appId: appX.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd' }, select: { id: true } });
  keyY = await db.appKey.create({ data: { id: generateId(), appId: appY.id, keyHash: `h-${generateId()}`, keyPreview: 'wxyz' }, select: { id: true } });
});

describe('#5045 — the App\'s own key reads its own App\'s teamHealth', () => {
  it('returns the view, by id and by URN, the same one a participant reads', async () => {
    const byId = await health(appX.id, keyCtx());
    const byUrn = await health(appX.urn, keyCtx());
    const asMember = await health(appX.id, userCtx());
    expect(byId).toMatchObject({ appId: appX.id, dark: false, episodeStart: null, windowSeconds: 1800 });
    expect(byId.workers.map((w: { workerId: string }) => w.workerId)).toEqual([anne.id]);
    expect(byUrn).toEqual(byId);
    expect(byId).toEqual(asMember);
  });

  it('shows an open episode to the key', async () => {
    const openedAt = new Date(Date.now() - 60_000);
    const eventId = generateId();
    await db.agentTeamEvent.create({ data: { id: eventId, appId: appX.id, type: 'team.dark', payload: {} } });
    await db.$executeRaw`INSERT INTO team_dark_episodes (id, app_id, event_id, opened_at) VALUES (${generateId()}, ${appX.id}, ${eventId}, ${toNaiveUtc(openedAt)}::timestamp)`;
    const h = await health(appX.id, keyCtx());
    expect(h.dark).toBe(true);
    expect(new Date(h.episodeStart).getTime()).toBe(openedAt.getTime());
  });

  it('is read-only: the read writes no event and no episode', async () => {
    const events = await db.agentTeamEvent.count();
    await health(appX.id, keyCtx());
    expect(await db.agentTeamEvent.count()).toBe(events);
    expect(await db.teamDarkEpisode.count()).toBe(0);
  });
});

describe('#5045 — everyone else gets the missing-App answer, byte for byte', () => {
  it('another App\'s key, asking for this App', async () => {
    const answer = await refusal(health(appX.id, keyYCtx()));
    expect(answer).toContain('APP_NOT_FOUND');
    expect(answer).toBe(await missing(keyYCtx()));
    // and the own key asking for another App
    expect(await refusal(health(appY.id, keyCtx()))).toBe(await missing(keyCtx()));
  });

  it('a key whose row names another App than the one it presents', async () => {
    const forged = keyCtx({ appKeyId: keyY.id });
    expect(await refusal(health(appX.id, forged))).toBe(await missing(forged));
  });

  it('a revoked own key', async () => {
    await db.appKey.update({ where: { id: keyX.id }, data: { revokedAt: new Date() } });
    expect(await refusal(health(appX.id, keyCtx()))).toBe(await missing(keyCtx()));
  });

  it('a deleted App', async () => {
    await db.app.update({ where: { id: appX.id }, data: { deletedAt: new Date() } });
    expect(await refusal(health(appX.id, keyCtx()))).toBe(await missing(keyCtx()));
  });

  it('an App whose organization is deleted', async () => {
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    expect(await refusal(health(appX.id, keyCtx()))).toBe(await missing(keyCtx()));
  });
});

describe('#5045 — no session is bound to a key', () => {
  it('an own key carrying a session, a refused binding or a worker is refused, never narrowed', async () => {
    for (const c of [keyCtx({ sessionId: generateId() }), keyCtx({ sessionBindingRefused: true })]) {
      expect(await refusal(health(appX.id, c))).toContain('APP_KEY_SESSION_BOUND');
    }
    expect(await refusal(runAsActor({ workerId: anne.id, agentId }, () => health(appX.id, keyCtx())))).toContain('APP_KEY_SESSION_BOUND');
  });

  it('a foreign App is still "not found" first, never a session refusal', async () => {
    const c = keyCtx({ sessionId: generateId() });
    expect(await refusal(health(appY.id, c))).toBe(await refusal(health(generateId(), keyCtx())));
  });
});

describe('#5045 — participants are unchanged', () => {
  it('a participant reads; a stranger gets the missing-App answer', async () => {
    expect((await health(appX.id, userCtx())).appId).toBe(appX.id);
    expect(await refusal(health(appX.id, userCtx(stranger.id)))).toBe(await missing(userCtx(stranger.id)));
  });
});

describe('#5045 — a run still reads through the roster helper\'s run arm', () => {
  it('a running automation with the App\'s team-snapshot grant reads teamHealth, as before', async () => {
    const triggerId = (await db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId: appX.id,
      name: 'Health automation', cron: '* * * * *', entryNodeUrn: 'hrn:node:th.example:flows:report' } })).id;
    await M.setAutomationTeamSnapshotGrant({}, { appRef: appX.id, triggerKind: 'SCHEDULE', triggerId }, userCtx());
    const run = await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: appX.id, agentId: await testRunAgentId(db, orgId, appX.id),
      userId: null, triggerKind: 'SCHEDULE', triggerId, entryNodeUrn: 'hrn:node:th.example:flows:report', status: 'RUNNING' } });
    expect((await health(appX.id, runContext(db, run))).appId).toBe(appX.id);
  });
});

describe('#5045 — the shared roster helper is NOT widened (gate scope)', () => {
  const siblings: Array<[string, (ctx: Context, appRef: string) => Promise<unknown>]> = [
    ['teamRoster', (c, appRef) => Q.teamRoster({}, { appRef }, c)],
    ['saturationAlarmWakeRoles', (c, appRef) => Q.saturationAlarmWakeRoles({}, { appRef }, c)],
    ['externalTasksReport', (c, appRef) => Q.externalTasksReport({}, { appRef }, c)],
    ['appRoleLists', (c, appRef) => Q.appRoleLists({}, { appRef }, c)],
    ['teamUtilization', (c, appRef) => Q.teamUtilization({}, { appRef }, c)],
    ['teamMetrics', (c, appRef) => Q.teamMetrics({}, { appRef }, c)],
  ];
  for (const [name, read] of siblings) {
    it(`${name}: an own key still gets the missing-App answer; a participant still reads`, async () => {
      expect(await refusal(read(keyCtx(), appX.id))).toBe(await refusal(read(keyCtx(), generateId())));
      expect(await refusal(read(keyCtx(), appX.id))).toContain('APP_NOT_FOUND');
      await expect(read(userCtx(), appX.id)).resolves.toBeDefined();
    });
  }
});

/**
 * #5932 BLIND F1 (Dara): the key arm waits on the App's shared authority anchors BEFORE its body runs, and Prisma's
 * interactive timeout does not cancel an in-flight lock wait. The budget must therefore be in force before the anchors:
 * with an exclusive anchor held past the budget, the own key's read is cancelled at the budget (57014) and answered
 * TEAM_READ_BUSY, instead of waiting for the holder.
 */
describe('#5045 — the own key\'s read is bounded while it waits on the App\'s authority anchors', () => {
  const HOLD_MS = Math.ceil(TEAM_READ_TX_TIMEOUT_MS * 1.8); // 9 s
  const REFUSED_BY = TEAM_READ_TX_TIMEOUT_MS * 1.5; // 7.5 s

  it('an exclusive anchor holder (a revocation or deletion in flight) gets the read cancelled at the budget, typed TEAM_READ_BUSY', async () => {
    let locked!: () => void;
    const held = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'app', id: appX.id }], 'exclusive');
      locked();
      await new Promise((r) => setTimeout(r, HOLD_MS));
    }, { timeout: HOLD_MS * 3 });
    await Promise.race([held, holder]);
    const t0 = Date.now();
    const outcome = await health(appX.id, keyCtx()).then((v: unknown) => ({ resolved: v, thrown: undefined as any }), (e: any) => ({ resolved: undefined, thrown: e }));
    const elapsed = Date.now() - t0;
    await holder;
    expect(outcome.resolved, `answered after ${elapsed} ms: the anchor wait was never cancelled`).toBeUndefined();
    expect(elapsed, `refused after ${elapsed} ms`).toBeLessThan(REFUSED_BY);
    expect(outcome.thrown.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true });
    const cause = outcome.thrown.cause;
    const sqlstate = cause instanceof Prisma.PrismaClientKnownRequestError ? String((cause.meta as { code?: unknown } | undefined)?.code) : undefined;
    expect(sqlstate, `cause: ${String(cause)}`).toBe('57014');
  }, 30_000);

  /**
   * #5932 LOCAL F1 (Baloo, at 549d969e): with #5810 on main, a host key's read records one HostKeyUse. The busy refusal
   * the client sees (TEAM_READ_BUSY) must be the code the use row records, not INTERNAL_SERVER_ERROR: the mapping of the
   * cancel to TEAM_READ_BUSY happens inside the recorded call. Still one row, and the read still bounded.
   */
  it('a HOST key refused busy records TEAM_READ_BUSY as its use, one row', async () => {
    await joinHostForKey(db, keyX.id, 'orca1');
    await M.grantAppKeyScope({}, { id: keyX.id, scope: 'host:operate', hostId: 'orca1' }, userCtx());
    let locked!: () => void;
    const held = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'app', id: appX.id }], 'exclusive');
      locked();
      await new Promise((r) => setTimeout(r, HOLD_MS));
    }, { timeout: HOLD_MS * 3 });
    await Promise.race([held, holder]);
    const t0 = Date.now();
    const thrown = await health(appX.id, keyCtx()).then(() => undefined, (e: any) => e);
    const elapsed = Date.now() - t0;
    await holder;
    expect(thrown?.extensions, `refused after ${elapsed} ms`).toMatchObject({ code: 'TEAM_READ_BUSY' });
    expect(elapsed).toBeLessThan(REFUSED_BY);
    const rows = await db.hostKeyUse.findMany({ where: { appKeyId: keyX.id } });
    expect(rows.map((r) => [r.action, r.refusedCode])).toEqual([['read', 'TEAM_READ_BUSY']]);
  }, 30_000);
});

/**
 * #5932 a40f0421 (Xenophon's condition on the shared-helper edit): `beforeAnchors` is opt-in. Every other
 * `withReadableApp` caller passes none, so its transaction runs exactly as before: no statement budget is set in it
 * (the session default stands), in the key arm, the coherent key arm, the person arm and the run arm. Only a caller
 * that passes the hook gets the budget.
 */
describe('#5045 — withReadableApp\'s beforeAnchors changes no caller that does not pass it', () => {
  const timeoutIn = (c: Context) => c.db.$queryRaw<Array<{ t: string }>>`SELECT current_setting('statement_timeout') AS t`.then((r) => r[0]!.t);
  let baseline: string;
  beforeEach(async () => { baseline = await db.$transaction((tx) => timeoutIn({ db: tx } as never)); });

  it('key arm, plain and coherent: the session default, unchanged', async () => {
    expect(await withReadableApp(keyCtx(), appX.id, (c) => timeoutIn(c))).toBe(baseline);
    expect(await withReadableApp(keyCtx(), appX.id, (c) => timeoutIn(c), false, undefined, { coherent: true })).toBe(baseline);
  });

  it('person arm and run arm: the session default, unchanged', async () => {
    expect(await withReadableApp(userCtx(), appX.id, (c) => timeoutIn(c))).toBe(baseline);
    expect(await withReadableApp(userCtx(), appX.id, (c) => timeoutIn(c), false, undefined, { coherent: true })).toBe(baseline);
    const triggerId = (await db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId: appX.id,
      name: 'Budget automation', cron: '* * * * *', entryNodeUrn: 'hrn:node:th.example:flows:report' } })).id;
    await M.setAutomationTeamSnapshotGrant({}, { appRef: appX.id, triggerKind: 'SCHEDULE', triggerId }, userCtx());
    const run = await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: appX.id, agentId: await testRunAgentId(db, orgId, appX.id),
      userId: null, triggerKind: 'SCHEDULE', triggerId, entryNodeUrn: 'hrn:node:th.example:flows:report', status: 'RUNNING' } });
    expect(await withReadableApp(runContext(db, run), appX.id, (c) => timeoutIn(c), true)).toBe(baseline);
  });

  it('only a caller that passes the hook gets the budget, and only in its own transaction', async () => {
    const withHook = await withReadableApp(keyCtx(), appX.id, (c) => timeoutIn(c), false, undefined, {
      coherent: true, beforeAnchors: (tx) => applyTeamReadStatementBudget(tx),
    });
    expect(withHook).not.toBe(baseline);
    expect(withHook).toBe(`${TEAM_READ_TX_TIMEOUT_MS / 1000}s`); // Postgres renders 5000ms as 5s
    // transaction-local: the next plain read is back to the default
    expect(await withReadableApp(keyCtx(), appX.id, (c) => timeoutIn(c))).toBe(baseline);
  });
});

/**
 * #5932 SEC10 F1 (Rook): a key revoked while its read waits on the App's anchors. The read's repeatable-read snapshot
 * starts at its first statement (the budget, before the anchors), so the snapshot still sees the key live; the key's own
 * `app_keys ... FOR SHARE` after the anchors is what turns the committed revocation into a serialization failure, and the
 * retry's fresh gate refuses. The answer is the missing-App refusal, never the view.
 */
describe('#5045 — a key revoked while its teamHealth read waits on the anchors reads nothing', () => {
  async function raceWith(mutate: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let locked!: (pid: number) => void;
    const held = new Promise<number>((r) => { locked = r; });
    let release!: () => void;
    const go = new Promise<void>((r) => { release = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'app', id: appX.id }], 'exclusive');
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      locked(pid);
      await go;
      await mutate(tx);
    }, { timeout: 20_000 });
    let read: Promise<{ v?: unknown; e?: unknown }> | undefined;
    let pollFailed = false;
    let pollFailure: unknown;
    try {
      const holderPid = await Promise.race([held, holder.then(() => { throw new Error('holder ended before locking'); })]);
      const seen = budgetPids.length;
      read = health(appX.id, keyCtx()).then((v: unknown) => ({ v }), (e: unknown) => ({ e }));
      // The read under test must be observed WAITING on this holder's own App anchor before the holder changes
      // anything: its backend (recorded by its budget statement, which runs before the anchors) is the waiter.
      let readPid: number | undefined;
      let observed = false;
      for (let i = 0; i < 100 && !observed; i++) {
        readPid ??= budgetPids[seen];
        if (readPid !== undefined) {
          const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_locks w JOIN pg_locks h
              ON h.locktype = 'advisory' AND h.granted AND h.pid = ${holderPid}
             AND w.database = h.database AND w.classid = h.classid AND w.objid = h.objid AND w.objsubid = h.objsubid
            WHERE w.locktype = 'advisory' AND NOT w.granted AND w.pid = ${readPid}`;
          observed = n > 0;
        }
        if (!observed) await new Promise((r) => setTimeout(r, 50));
      }
      expect(readPid, 'the read under test never ran its budget statement').toBeDefined();
      expect(observed, 'the read under test never waited on the held App anchor').toBe(true);
    } catch (e) {
      pollFailed = true;
      pollFailure = e;
    } finally {
      release();
    }
    // The holder's mutation and commit must succeed, or the read is judged against a change that never landed. A
    // polling failure stays the reported one; a holder failure after a good poll is reported as itself.
    try {
      await holder;
    } catch (e) {
      if (!pollFailed) throw e;
    }
    if (pollFailed) throw pollFailure;
    return read!;
  }

  it('revoked mid-wait: the missing-App refusal', async () => {
    const outcome: any = await raceWith((tx) => tx.appKey.update({ where: { id: keyX.id }, data: { revokedAt: new Date() } }));
    expect(outcome.v, 'the read answered with a key revoked while it waited').toBeUndefined();
    expect(await refusal(Promise.reject(outcome.e))).toBe(await missing(keyCtx()));
  }, 30_000);

  it('control: an unrelated change mid-wait, the key still reads', async () => {
    const outcome: any = await raceWith((tx) => tx.app.update({ where: { id: appY.id }, data: { name: 'Y2' } }));
    expect(outcome.e).toBeUndefined();
    expect(outcome.v.appId).toBe(appX.id);
  }, 30_000);
});
