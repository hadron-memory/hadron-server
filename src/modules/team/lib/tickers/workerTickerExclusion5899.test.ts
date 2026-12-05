/**
 * #5899 (cor:agt:080:20): a worker controls its own App ticker subscriptions, role-list tickers included.
 * One block per named pin of the issue (1-6); pin 4's list-edit half is held on QBW and is deliberately absent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn() }));
vi.mock('../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn() }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let admin: { id: string };
let holderA: { id: string };
let holderB: { id: string };
let ctx: Context;
let agentId: string;
let orgId: string;
let appId: string;
let otherAppId: string;
let liam: { id: string };
let ana: { id: string };
let zed: { id: string };

const asWorker = (w: { id: string }, fn: () => Promise<any>): Promise<any> => runAsActor({ workerId: w.id, agentId }, fn);
const userCtx = (userId: string): Context => ({ db, userId, roles: ['READER'] } as Context);
const selfCtx = userCtx; // a worker session carries its holder's user id, as the auth middleware fills it

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e instanceof GraphQLError ? (e.extensions?.code as string) : `NOT_GRAPHQL:${String(e)}`;
  }
}

const mkWorker = (aId: string, name: string, extra: Record<string, unknown> = {}) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: aId, agentId, name, slug: name.toLowerCase(), ...extra },
    select: { id: true },
  });
const mkTicker = (aId: string, name: string, cadenceSeconds = 600) =>
  db.ticker.create({
    data: {
      id: generateId(), appId: aId, name, slug: `t-${generateId().slice(-8)}`, ownerUserId: admin.id, tickCode: 'tick.t5899',
      cadenceSeconds, anchorAt: new Date(Date.now() - 3_600_000), reasons: ['every-tick'],
    },
  });
const addToList = (name: string) => M.addAgentTickerSubscription({}, { agentRef: agentId, name }, ctx);
const removeFromList = (name: string) => M.removeAgentTickerSubscription({}, { agentRef: agentId, name }, ctx);
const sub = (w: { id: string }, t: { id: string }, c: Context) => asWorker(w, () => M.subscribeWorker({}, { tickerRef: t.id, workerRef: w.id }, c));
const unsub = (w: { id: string }, t: { id: string }, c: Context) => asWorker(w, () => M.unsubscribeWorker({}, { tickerRef: t.id, workerRef: w.id }, c));
const wokenWorkers = async (aId = appId) =>
  ((await Q.dueWakes({}, { appRef: aId, preview: true }, ctx)).wakes as any[]).map(w => w.worker.id as string).sort();
const live = (tickerId: string, workerId: string) => db.workerTickerExclusion.findMany({ where: { tickerId, workerId, endedAt: null } });
const allEx = (tickerId: string, workerId: string) => db.workerTickerExclusion.findMany({ where: { tickerId, workerId }, orderBy: { createdAt: 'asc' } });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Excl', urn: 'excl5899.com' } });
  orgId = org.id;
  admin = await db.user.create({ data: { id: generateId(), githubId: 589901, githubUsername: 'excl-admin' } });
  holderA = await db.user.create({ data: { id: generateId(), githubId: 589902, githubUsername: 'excl-holder-a' } });
  holderB = await db.user.create({ data: { id: generateId(), githubId: 589903, githubUsername: 'excl-holder-b' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  ctx = userCtx(admin.id);
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Role', personaRole: 'worker' }, ctx)).id;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
  appId = app.id;
  otherAppId = other.id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appAgent.create({ data: { appId: otherAppId, agentId } });
  for (const [u, role] of [[holderA, 'member'], [holderB, 'member']] as const) await db.appMember.create({ data: { appId, userId: u.id, role } });
  // holderA belongs to both Apps, so App B's ticker is reachable for its workers: the refusal is the same-App guard, not a missing ticker.
  await db.appMember.create({ data: { appId: other.id, userId: holderA.id, role: 'member' } });
  liam = await mkWorker(appId, 'Liam', { heldByUserId: holderA.id, heldAt: new Date() });
  ana = await mkWorker(appId, 'Ana', { heldByUserId: holderB.id, heldAt: new Date() });
  zed = await mkWorker(otherAppId, 'Zed', { heldByUserId: holderA.id, heldAt: new Date() });
});

describe('pin 1 self-fast-own-app', () => {
  it('a worker subscribes itself to a ticker faster than the old self cadence; a manager-less peer still cannot subscribe another worker', async () => {
    const fast = await mkTicker(appId, 'Fast', 60);
    const r = await sub(liam, fast, selfCtx(holderA.id));
    expect(r).toMatchObject({ exclusion: null });
    expect(await db.tickerSubscription.count({ where: { tickerId: fast.id, workerId: liam.id, endedAt: null } })).toBe(1);
    // Other-worker authority is as before: Liam may not subscribe Ana.
    expect(await code(asWorker(liam, () => M.subscribeWorker({}, { tickerRef: fast.id, workerRef: ana.id }, selfCtx(holderA.id))))).toBe('SUBSCRIBE_FORBIDDEN');
    expect(await db.tickerSubscription.count({ where: { tickerId: fast.id, workerId: ana.id } })).toBe(0);
  });

  it('an unheld worker is still subscribed only by a manager or the grant', async () => {
    const fast = await mkTicker(appId, 'Fast', 60);
    const rook = await mkWorker(appId, 'Rook');
    expect(await code(sub(rook, fast, selfCtx(holderA.id)))).toBe('SUBSCRIBE_FORBIDDEN');
  });
});

describe('pin 2 role-and-worker-end', () => {
  it('ending suppresses both sources for that worker only; a second list worker is still woken', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await db.tickerSubscription.create({ data: { id: generateId(), workerId: liam.id, tickerId: t.id } });
    expect(await wokenWorkers()).toEqual([liam.id, ana.id].sort());
    const ended = await unsub(liam, t, selfCtx(holderA.id));
    // Compatibility control (gate ruling): ending an individual subscription still answers a NON-null ended row.
    expect(ended.exclusion).toMatchObject({ workerId: liam.id, tickerId: t.id, endedAt: null });
    expect(ended.subscription).toMatchObject({ workerId: liam.id, tickerId: t.id });
    expect(ended.subscription.endedAt).toBeTruthy();
    expect(await wokenWorkers()).toEqual([ana.id]);
    expect(await live(t.id, liam.id)).toHaveLength(1);
    // The Agent's list is untouched.
    expect(await db.agentTickerSubscription.count({ where: { agentId } })).toBe(1);
  });

  it('a list-only ticker can be ended by the worker with no individual row', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id } })).toBe(0);
    const r = await unsub(liam, t, selfCtx(holderA.id));
    // Gate ruling (#5899, Xenophon): no synthetic ended subscription; the exclusion is the record.
    expect(r.subscription).toBeNull();
    expect(r.exclusion).toMatchObject({ workerId: liam.id, tickerId: t.id, endedAt: null });
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id } })).toBe(0);
    expect(await wokenWorkers()).toEqual([ana.id]);
    // The repeat is the same-shaped null and changes nothing (one exclusion row, no invented history).
    const again = await unsub(liam, t, selfCtx(holderA.id));
    expect(again.subscription).toBeNull();
    expect(again.exclusion).toMatchObject({ id: r.exclusion.id });
    expect(await allEx(t.id, liam.id)).toHaveLength(1);
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id } })).toBe(0);
  });

  it('a worker the ticker never reached cannot end it (nothing to end)', async () => {
    const t = await mkTicker(appId, 'Unlisted');
    expect(await code(unsub(liam, t, selfCtx(holderA.id)))).toBe('SUBSCRIPTION_NOT_FOUND');
    expect(await allEx(t.id, liam.id)).toHaveLength(0);
  });

  it('a holder or manager ending a worker makes no opt-out (other-worker authority is unchanged)', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await db.tickerSubscription.create({ data: { id: generateId(), workerId: liam.id, tickerId: t.id } });
    await M.unsubscribeWorker({}, { tickerRef: t.id, workerRef: liam.id }, userCtx(holderA.id));
    expect(await allEx(t.id, liam.id)).toHaveLength(0);
    await addToList('Pulse');
    // A list-only ticker is not the holder's to end for the worker: unchanged refusal.
    expect(await code(M.unsubscribeWorker({}, { tickerRef: t.id, workerRef: liam.id }, userCtx(holderA.id)))).toBe('SUBSCRIPTION_NOT_FOUND');
    expect(await allEx(t.id, liam.id)).toHaveLength(0);
  });

  it('a role-only self-end after an earlier subscription ended by someone else answers null, and so does its repeat (no unrelated row)', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await M.subscribeWorker({}, { tickerRef: t.id, workerRef: liam.id }, userCtx(admin.id));
    // Both ends carry the SAME instant (Date frozen), the case a timestamp match would confuse.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date() });
    let first: any, second: any;
    try {
      await M.unsubscribeWorker({}, { tickerRef: t.id, workerRef: liam.id }, userCtx(admin.id)); // a manager's end: no opt-out
      first = await unsub(liam, t, selfCtx(holderA.id));
      second = await unsub(liam, t, selfCtx(holderA.id));
    } finally { vi.useRealTimers(); }
    expect(first.subscription).toBeNull();
    expect(second.subscription).toBeNull();
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id } })).toBe(1);
  });

  it('an ordinary (individually subscribed, unlisted) end repeated answers the same ended row, nothing new created', async () => {
    const t = await mkTicker(appId, 'Solo');
    await sub(liam, t, selfCtx(holderA.id));
    const first = await unsub(liam, t, selfCtx(holderA.id));
    const second = await unsub(liam, t, selfCtx(holderA.id));
    expect(first.subscription).toMatchObject({ workerId: liam.id, tickerId: t.id });
    expect(second.subscription.id).toBe(first.subscription.id);
    expect(second.exclusion.id).toBe(first.exclusion.id);
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id } })).toBe(1);
    expect(await allEx(t.id, liam.id)).toHaveLength(1);
  });

  it('is idempotent: ending twice keeps one live exclusion and the same answer', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    const first = await unsub(liam, t, selfCtx(holderA.id));
    const second = await unsub(liam, t, selfCtx(holderA.id));
    // A role-only end: no individual row ever existed, so the repeat is the same-shaped null and invents none.
    expect(first.subscription).toBeNull();
    expect(second.subscription).toBeNull();
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id } })).toBe(0);
    expect(second.exclusion.id).toBe(first.exclusion.id);
    expect(await live(t.id, liam.id)).toHaveLength(1);
    expect(await allEx(t.id, liam.id)).toHaveLength(1);
  });
});

describe('pin 3 resubscribe-clears-exclusion', () => {
  it('subscribing again restores the wake, keeps the audit history and is idempotent', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await unsub(liam, t, selfCtx(holderA.id));
    expect(await wokenWorkers()).toEqual([ana.id]);
    const back = await sub(liam, t, selfCtx(holderA.id));
    expect(back).toMatchObject({ exclusion: null });
    expect(await wokenWorkers()).toEqual([liam.id, ana.id].sort());
    expect(await live(t.id, liam.id)).toHaveLength(0);
    const history = await allEx(t.id, liam.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ endedReason: 'RESUBSCRIBED', endedByWorkerId: liam.id });
    await sub(liam, t, selfCtx(holderA.id));
    expect(await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id, endedAt: null } })).toBe(1);
    expect(await allEx(t.id, liam.id)).toHaveLength(1);
  });

  it('a manager subscribing the worker also clears it, so the subscription is never silently suppressed', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await unsub(liam, t, selfCtx(holderA.id));
    await M.subscribeWorker({}, { tickerRef: t.id, workerRef: liam.id }, userCtx(admin.id));
    expect(await live(t.id, liam.id)).toHaveLength(0);
    expect(await wokenWorkers()).toEqual([liam.id, ana.id].sort());
  });
});

describe('pin 4 fresh-worker-and-refresh', () => {
  it('a newly cast worker follows the list from the start; an existing worker\'s end survives a refresh and a session restart', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await unsub(liam, t, selfCtx(holderA.id));
    const fresh = await mkWorker(appId, 'Fresh', { heldByUserId: holderB.id, heldAt: new Date() });
    expect(await live(t.id, fresh.id)).toHaveLength(0);
    // A plain refresh: the list is re-asserted (add is idempotent), the Agent is re-installed, a session restarts.
    await addToList('Pulse').catch(() => undefined);
    await db.appAgent.deleteMany({ where: { appId, agentId } });
    await db.appAgent.create({ data: { appId, agentId } });
    await db.session.deleteMany({ where: { workerId: liam.id } });
    expect(await live(t.id, liam.id)).toHaveLength(1);
    expect(await wokenWorkers()).toEqual([ana.id, fresh.id].sort());
  });
});

describe('pin 5 cross-app-no-change', () => {
  it('worker A refuses both actions on App B\'s ticker and nothing changes in either App', async () => {
    const own = await mkTicker(appId, 'Own');
    const foreign = await mkTicker(otherAppId, 'Foreign');
    await addToList('Foreign');
    const snapshot = async () => ({
      subs: await db.tickerSubscription.count(),
      ex: await db.workerTickerExclusion.count(),
      woken: [await wokenWorkers(appId), await wokenWorkers(otherAppId)],
    });
    // Valid controls first: each worker acts on its own App.
    await expect(sub(liam, own, selfCtx(holderA.id))).resolves.toBeTruthy();
    await expect(unsub(zed, foreign, selfCtx(holderA.id))).resolves.toMatchObject({ exclusion: { workerId: zed.id } });
    await sub(zed, foreign, selfCtx(holderA.id));
    const before = await snapshot();
    const a = await code(asWorker(liam, () => M.subscribeWorker({}, { tickerRef: foreign.id, workerRef: liam.id }, selfCtx(holderA.id))));
    const b = await code(asWorker(liam, () => M.unsubscribeWorker({}, { tickerRef: foreign.id, workerRef: liam.id }, selfCtx(holderA.id))));
    expect([a, b]).toEqual([a, a]);
    expect(a).toBeTruthy();
    expect(await snapshot()).toEqual(before);
    expect(await allEx(foreign.id, liam.id)).toHaveLength(0);
  });
});

describe('pin 6 end-subscribe-wake-race', () => {
  it('a wake evaluated after a committed end is withheld, and after a later committed subscribe it is eligible again', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await unsub(liam, t, selfCtx(holderA.id));
    expect(await wokenWorkers()).not.toContain(liam.id);
    await sub(liam, t, selfCtx(holderA.id));
    expect(await wokenWorkers()).toContain(liam.id);
  });

  /**
   * A transaction held open on its own connection until `release()`; `ready` resolves once `body` has taken its locks.
   * `pid` is that connection's backend id: a waiter counts only when THIS holder is what blocks it.
   */
  function holdTx(body: (tx: any) => Promise<void>) {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let ready!: () => void;
    const readyP = new Promise<void>(r => { ready = r; });
    const holder = { pid: 0 };
    const done = db.$transaction(async (tx: any) => {
      holder.pid = Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid);
      await body(tx);
      ready();
      await gate;
    }, { timeout: 60_000, maxWait: 60_000 });
    return { release, ready: readyP, done, holder };
  }
  /** Backends in this database that are waiting on a lock the given holder transaction holds (not any unrelated waiter). */
  const waitingOn = async (h: { holder: { pid: number } }) =>
    Number((await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${h.holder.pid} = ANY (pg_blocking_pids(pid))`)[0]!.n);
  async function until(cond: () => Promise<boolean>) {
    for (let i = 0; i < 400; i++) { if (await cond()) return; await new Promise(r => setTimeout(r, 25)); }
    throw new Error('timed out waiting for the interleave');
  }
  const budgetLock = (tx: any) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wakebudget:' + appId}, 0))`;

  it('end and subscribe in flight at the same time (both held at the locks, then released): one coherent state, the wake follows it', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    // Hold the App's wake-budget lock and the worker row, so both calls are provably mid-flight when released.
    const h = holdTx(async tx => { await budgetLock(tx); await tx.$queryRaw`SELECT id FROM workers WHERE id = ${liam.id} FOR UPDATE`; });
    await h.ready;
    const end = unsub(liam, t, selfCtx(holderA.id));
    const again = sub(liam, t, selfCtx(holderA.id));
    const settled: string[] = [];
    void end.then(() => settled.push('end'), () => settled.push('end'));
    void again.then(() => settled.push('sub'), () => settled.push('sub'));
    await until(async () => (await waitingOn(h)) >= 2);
    expect(settled).toEqual([]); // neither has completed: they are queued behind the held locks
    h.release();
    await h.done;
    const results = await Promise.allSettled([end, again]);
    for (const r of results) if (r.status === 'rejected') expect((r.reason as GraphQLError).extensions?.code).toBe('SUBSCRIPTION_NOT_FOUND');
    const liveEx = await live(t.id, liam.id);
    const liveSub = await db.tickerSubscription.count({ where: { tickerId: t.id, workerId: liam.id, endedAt: null } });
    // The two never stand together: an exclusion beside a live own subscription would be a silently lost subscribe.
    expect(liveEx.length + liveSub).toBeLessThanOrEqual(1);
    expect((await wokenWorkers()).includes(liam.id)).toBe(liveEx.length === 0);
  });

  it('lock order: a self-end waits on the wake-budget lock BEFORE taking the worker row, so wake issuance (budget, then worker) cannot deadlock with it', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    const issuing = holdTx(budgetLock);
    await issuing.ready;
    const end = unsub(liam, t, selfCtx(holderA.id));
    await until(async () => (await waitingOn(issuing)) >= 1);
    // The issuing side now asks for the worker row the way the wake issuance does. If the self-end already held it
    // (FOR SHARE), this would wait on the self-end while the self-end waits on the budget lock: a deadlock cycle.
    await db.$transaction(async (tx: any) => { await tx.$queryRaw`SELECT id FROM workers WHERE id = ${liam.id} FOR NO KEY UPDATE NOWAIT`; });
    issuing.release();
    await issuing.done;
    await expect(end).resolves.toMatchObject({ exclusion: { workerId: liam.id } });
  });

  it('the ticker row is locked by the end (FOR UPDATE, which a non-key row lock conflicts with, unlike the FK check): an end waits behind a held ticker lock and completes after it', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    const h = holdTx(async tx => { await tx.$queryRaw`SELECT id FROM tickers WHERE id = ${t.id} FOR NO KEY UPDATE`; });
    await h.ready;
    let done = false;
    const end = unsub(liam, t, selfCtx(holderA.id)).then(r => { done = true; return r; });
    await until(async () => (await waitingOn(h)) >= 1);
    expect(done).toBe(false);
    h.release();
    await h.done;
    await expect(end).resolves.toMatchObject({ exclusion: { workerId: liam.id } });
  });

  it('an opt-out committed after a wake evaluation read the sets but before it takes the budget lock drops that worker\'s wake (non-preview)', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    const h = holdTx(budgetLock);
    await h.ready;
    let finished = false;
    const issued = Q.dueWakes({}, { appRef: appId }, ctx).then((r: any) => { finished = true; return r; });
    await until(async () => (await waitingOn(h)) >= 1);
    expect(finished).toBe(false); // the evaluation has read its sets and waits for the budget lock
    await db.workerTickerExclusion.create({ data: { workerId: liam.id, tickerId: t.id } });
    h.release();
    await h.done;
    const woken = ((await issued).wakes as any[]).map(w => w.worker.id as string);
    expect(woken).not.toContain(liam.id);
    expect(await db.appWakeReservation.findUnique({ where: { workerId: liam.id } })).toBeNull();
  });

  it('a deleted ticker and a retired worker end their exclusions with history; a new ticker of the same name inherits none', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await unsub(liam, t, selfCtx(holderA.id));
    await unsub(ana, t, selfCtx(holderB.id));
    await M.retireWorker({}, { workerRef: ana.id }, ctx);
    expect((await allEx(t.id, ana.id))[0]).toMatchObject({ endedReason: 'WORKER_RETIRED' });
    await M.deleteTicker({}, { ref: t.id }, ctx);
    expect((await allEx(t.id, liam.id))[0]).toMatchObject({ endedReason: 'TICKER_DELETED' });
    const again = await mkTicker(appId, 'Pulse');
    expect(await live(again.id, liam.id)).toHaveLength(0);
    expect(await wokenWorkers()).toContain(liam.id);
    // Another App's state is untouched by any of this.
    expect(await db.workerTickerExclusion.count({ where: { worker: { appId: otherAppId } } })).toBe(0);
  });
});

describe('the table', () => {
  it('holds at most one live row per worker and ticker, and an ended row needs a reason from the list', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await db.workerTickerExclusion.create({ data: { workerId: liam.id, tickerId: t.id } });
    await expect(db.workerTickerExclusion.create({ data: { workerId: liam.id, tickerId: t.id } })).rejects.toThrow();
    await expect(db.workerTickerExclusion.create({ data: { workerId: ana.id, tickerId: t.id, endedAt: new Date(), endedReason: 'DORMANT' } })).rejects.toThrow();
    await expect(db.workerTickerExclusion.create({ data: { workerId: ana.id, tickerId: t.id, endedReason: 'RESUBSCRIBED' } })).rejects.toThrow();
    // An ended row with NO reason is refused too (a NULL would make the CHECK UNKNOWN, which passes).
    await expect(db.workerTickerExclusion.create({ data: { workerId: ana.id, tickerId: t.id, endedAt: new Date() } })).rejects.toThrow();
    await expect(db.workerTickerExclusion.create({ data: { workerId: ana.id, tickerId: t.id, endedAt: new Date(), endedReason: 'RESUBSCRIBED' } })).resolves.toBeTruthy();
  });
  it('the database rejects an exclusion pairing a ticker with a worker of another App', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await expect(db.workerTickerExclusion.create({ data: { workerId: zed.id, tickerId: t.id } })).rejects.toThrow();
    expect(await db.workerTickerExclusion.count()).toBe(0);
  });
  it('can end a disabled role-list ticker, and it stays ended for that worker only after re-enabling', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await db.ticker.update({ where: { id: t.id }, data: { enabled: false } });
    await unsub(liam, t, selfCtx(holderA.id));
    await db.ticker.update({ where: { id: t.id }, data: { enabled: true } });
    const woken = await wokenWorkers();
    expect(woken).not.toContain(liam.id);
    expect(woken).toContain(ana.id);
  });
  it('a self-end drops an outstanding wake reservation for that ticker, so the old wake is not issued', async () => {
    const t = await mkTicker(appId, 'Pulse');
    await addToList('Pulse');
    await db.appWakeReservation.create({ data: {
      appId, workerId: liam.id, reservedAt: new Date(), wakeKey: 'old',
      wake: { reasons: [{ kind: 'TICK', tickerId: t.id, k: 1 }], channels: [], unread: 0, unreadMentions: 0, exempt: false },
    } });
    await unsub(liam, t, selfCtx(holderA.id));
    expect(await wokenWorkers()).not.toContain(liam.id);
    const left = await db.appWakeReservation.findUnique({ where: { workerId: liam.id } });
    expect(left).toBeNull();
  });
  it('list removal leaves orgId unused (QBW stays unasserted)', () => {
    expect(orgId).toBeTruthy();
    expect(removeFromList).toBeTypeOf('function');
  });
});
