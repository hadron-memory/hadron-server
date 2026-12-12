/**
 * #6153: pins, on today's gate, of what the decision table (`accessGateDecisions6153.test.ts`) does not cover for the two
 * checks the gate is about to ask through its register of access rules (`core/needs.ts`, "Who may read or write a
 * memory"): who manages a `system` memory's definition, and the hold on a strict owner's memory made under an `app_id`.
 *
 * - A LEGACY strict owner's row (personal, `app_id` NULL, made under an Agent): the calling App must have that Agent
 *   installed, and the owner must hold an active subscription to it, on the write gate, the point read gate and the
 *   batch read gate (whose two lookups are preloaded once). The table's world has no such row.
 * - The CLIENT: inside a transaction, each check reads what that transaction wrote (the gate is asked with the
 *   transaction client, and so is every lookup behind it), so a lookup that used another client would answer from
 *   outside the transaction.
 * - The REQUEST MEMO: a node-content answer memoized for a request (`ctx.memoryReadCache`) is replayed until a fresh
 *   recheck (`isMemoryReadableFresh`, on `withoutRequestCaches`) re-reads the database; a batch's preload lives only as
 *   long as that batch.
 *
 * No module is mocked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { canReadMemory, canWriteToMemory, filterReadableMemoryIds, EXPLICIT_REF } from '../../modules/core/mcp/access-control.js';
import {
  isMemoryReadableCached, isMemoryReadableFresh, requireMemoryWriteAccess, withoutRequestCaches, type Context,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { getOrgReadableMemoryIds } from '../../modules/core/lib/auth/orgReadableMemory.js';

const tag = `arpin6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};
let run: AuthContext;

const userAuth = (id: string, roles: string[] = ['READER']) => ({ userId: id, roles, clientId: `user:${id}` }) as AuthContext;
const ctxOf = (auth: AuthContext, extra: Partial<Context> = {}) => ({ db, ...auth, ...extra }) as unknown as Context;
const allowed = async (p: Promise<unknown>) => { try { await p; return true; } catch { return false; } };

/** Runs `body` in a transaction that is always rolled back, and answers what `body` answered. */
async function inRolledBackTx<T>(body: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>): Promise<T> {
  const rollback = new Error('rollback');
  let out!: T;
  await expect(db.$transaction(async (tx) => { out = await body(tx); throw rollback; }, { timeout: 60_000 })).rejects.toBe(rollback);
  return out;
}

async function mem(name: string, data: Record<string, unknown>): Promise<string> {
  const id = generateId();
  await db.memory.create({ data: { id, name, urn: `${tag}-o:${name}`, ...data } as never });
  w[name] = id;
  return id;
}

beforeAll(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.org = org.id;
  for (const name of ['owner', 'admin', 'padmin', 'solo']) {
    const row = await db.user.create({ data: { handle: `${tag}-${name}`, email: `${tag}-${name}@example.test`, roles: name === 'padmin' ? ['ADMIN'] : ['READER'] } });
    w[name] = row.id;
  }
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.owner!, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.admin!, role: 'ADMIN' } });
  const agent = async (name: string) => (await db.agent.create({ data: { id: generateId(), name, urn: `${tag}-o:${name}`, organizationId: org.id } })).id;
  w.agentHeld = await agent('held');
  w.agentNotInstalled = await agent('not-installed');
  w.agentNoSub = await agent('no-sub');
  const app = await db.app.create({ data: { id: generateId(), name: `${tag}-app`, urn: `${tag}-o:app`, organizationId: org.id } });
  w.app = app.id;
  await db.appAgent.create({ data: { appId: app.id, agentId: w.agentHeld } });
  await db.appAgent.create({ data: { appId: app.id, agentId: w.agentNoSub } });
  await db.agentSubscription.create({ data: { userId: w.owner!, agentId: w.agentHeld, activatedAt: new Date() } });
  await db.agentSubscription.create({ data: { userId: w.owner!, agentId: w.agentNotInstalled, activatedAt: new Date() } });

  // Legacy strict owner's rows: no app_id, made under an Agent.
  const legacy = { class: 'personal', userId: w.owner, organizationId: org.id };
  await mem('legacy', { ...legacy, userMemoryOfAgentId: w.agentHeld });
  await mem('legacy:not-installed', { ...legacy, userMemoryOfAgentId: w.agentNotInstalled });
  await mem('legacy:no-sub', { ...legacy, userMemoryOfAgentId: w.agentNoSub });

  // System rows: an org-owned and a person-owned one that no live Agent points at yet (a transaction makes one).
  await mem('sys:org', { class: 'system', organizationId: org.id });
  await mem('sys:solo', { class: 'system', ownerUserId: w.solo, urn: `${tag}-solo:sys` });
  // An org-owned definition with its Agent, read by the org's ADMIN through the managed set.
  const defined = await mem('sys:defined', { class: 'system', organizationId: org.id });
  await db.agent.update({ where: { id: w.agentHeld }, data: { systemMemoryId: defined } });

  run = runAuthContext({ id: generateId(), appId: app.id, userId: w.owner!, organizationId: org.id });
});

afterAll(async () => {
  await db.agentSubscription.deleteMany({ where: { userId: w.owner } });
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.appAgent.deleteMany({ where: { appId: w.app } });
  await db.app.deleteMany({ where: { id: w.app } });
  await db.agent.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.orgMember.deleteMany({ where: { organizationId: w.org } });
  await db.organization.deleteMany({ where: { id: w.org } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

describe('a legacy strict owner\'s row (no app_id) under a run of its App', () => {
  const expected = { legacy: true, 'legacy:not-installed': false, 'legacy:no-sub': false };

  it('write: the App must have the Agent installed, and the owner must hold its subscription', async () => {
    for (const [name, ok] of Object.entries(expected)) {
      expect([name, await canWriteToMemory(db, run, w[name]!, EXPLICIT_REF)]).toEqual([name, ok]);
      expect([name, await canWriteToMemory(db, run, w[name]!)]).toEqual([name, ok]);
    }
  });

  it('read, point and batch: the same answers', async () => {
    for (const [name, ok] of Object.entries(expected)) {
      expect([name, await canReadMemory(db, run, w[name]!)]).toEqual([name, ok]);
    }
    const batch = await filterReadableMemoryIds(db, run, Object.keys(expected).map((n) => w[n]!));
    expect(Object.keys(expected).filter((n) => batch.has(w[n]!))).toEqual(['legacy']);
  });
});

describe('a legacy strict owner\'s row under the owner\'s own App selection (a direct owner: no subscription asked)', () => {
  // A user key with a selected App, as `hadron_set_active_app` pins it: the owner themself, so only the install is asked.
  const selected = () => ({ ...userAuth(w.owner!), apiKeyId: generateId(), appId: w.app! }) as AuthContext;
  const expected = { legacy: true, 'legacy:not-installed': false, 'legacy:no-sub': true };

  it('read, point and batch, and write: the App must have the Agent installed', async () => {
    for (const [name, ok] of Object.entries(expected)) {
      expect([name, await canReadMemory(db, selected(), w[name]!)]).toEqual([name, ok]);
      expect([name, await canWriteToMemory(db, selected(), w[name]!)]).toEqual([name, ok]);
    }
    const batch = await filterReadableMemoryIds(db, selected(), Object.keys(expected).map((n) => w[n]!));
    expect(Object.keys(expected).filter((n) => batch.has(w[n]!))).toEqual(['legacy', 'legacy:no-sub']);
  });
});

describe('inside a transaction, each check reads that transaction\'s rows', () => {
  it('the strict owner\'s hold: a subscription written in the transaction admits, on write, point read and batch read', async () => {
    const id = w['legacy:no-sub']!;
    const seen = await inRolledBackTx(async (tx) => {
      await tx.agentSubscription.create({ data: { userId: w.owner!, agentId: w.agentNoSub!, activatedAt: new Date() } });
      const c = tx as unknown as typeof db;
      return [await canWriteToMemory(c, run, id), await canReadMemory(c, run, id), (await filterReadableMemoryIds(c, run, [id])).has(id)];
    });
    expect(seen).toEqual([true, true, true]);
    expect(await canWriteToMemory(db, run, id)).toBe(false);
  });

  it('the legacy row\'s install: an installation written in the transaction admits', async () => {
    const id = w['legacy:not-installed']!;
    const seen = await inRolledBackTx(async (tx) => {
      await tx.appAgent.create({ data: { appId: w.app!, agentId: w.agentNotInstalled! } });
      const c = tx as unknown as typeof db;
      return [await canWriteToMemory(c, run, id), await canReadMemory(c, run, id), (await filterReadableMemoryIds(c, run, [id])).has(id)];
    });
    expect(seen).toEqual([true, true, true]);
  });

  it('an org-owned definition: an Agent pointed at it in the transaction makes the org ADMIN its manager (write, GraphQL write, read set)', async () => {
    const id = w['sys:org']!;
    const admin = userAuth(w.admin!);
    const seen = await inRolledBackTx(async (tx) => {
      await tx.agent.create({ data: { id: generateId(), name: 'tx-def', urn: `${tag}-o:tx-def`, organizationId: w.org!, systemMemoryId: id } });
      const c = tx as unknown as typeof db;
      return [
        await canWriteToMemory(c, admin, id),
        await allowed(requireMemoryWriteAccess(withoutRequestCaches(ctxOf(admin), tx), id)),
        (await getOrgReadableMemoryIds(c, w.admin!, id)).includes(id),
        (await getOrgReadableMemoryIds(c, w.admin!)).includes(id),
        // A fresh recheck inside the transaction reads the transaction's rows (withoutRequestCaches swaps in `tx`).
        await isMemoryReadableFresh(ctxOf(admin), id, tx),
      ];
    });
    expect(seen).toEqual([true, true, true, true, true]);
    expect([await canWriteToMemory(db, admin, id), (await getOrgReadableMemoryIds(db, w.admin!, id)).includes(id)]).toEqual([false, false]);
  });

  it('a person-owned definition: an Agent pointed at it in the transaction lets a platform admin write it (MCP and GraphQL)', async () => {
    const id = w['sys:solo']!;
    const padmin = userAuth(w.padmin!, ['ADMIN']);
    const seen = await inRolledBackTx(async (tx) => {
      await tx.agent.create({ data: { id: generateId(), name: 'tx-solo', urn: `${tag}-solo:tx`, ownerUserId: w.solo!, systemMemoryId: id } });
      const c = tx as unknown as typeof db;
      return [await canWriteToMemory(c, padmin, id), await allowed(requireMemoryWriteAccess(withoutRequestCaches(ctxOf(padmin), tx), id))];
    });
    expect(seen).toEqual([true, true]);
    expect(await canWriteToMemory(db, padmin, id)).toBe(false);
  });
});

describe('the managed set is narrowed as asked', () => {
  it('a single id or a list answers only those ids, the managed definition among them', async () => {
    const defined = w['sys:defined']!;
    expect(await getOrgReadableMemoryIds(db, w.admin!, defined)).toEqual([defined]);
    expect(await getOrgReadableMemoryIds(db, w.admin!, w['sys:org']!)).toEqual([]);
    expect(await getOrgReadableMemoryIds(db, w.admin!, [w['sys:org']!])).toEqual([]);
    expect(await getOrgReadableMemoryIds(db, w.admin!, [w['sys:org']!, defined])).toEqual([defined]);
    expect(await getOrgReadableMemoryIds(db, w.admin!)).toContain(defined);
    // An impersonation's one organization bounds the managed set too.
    expect(await getOrgReadableMemoryIds(db, w.admin!, defined, generateId())).toEqual([]);
  });
});

describe('a memoized answer is replayed until a fresh recheck re-reads', () => {
  it('the managed definition: a demotion is seen by the fresh recheck, not by the memo', async () => {
    const id = w['sys:defined']!;
    const ctx = ctxOf(userAuth(w.admin!));
    expect(await isMemoryReadableCached(ctx, id)).toBe(true);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: w.org!, userId: w.admin! } }, data: { role: 'READER' } });
    try {
      expect(await isMemoryReadableCached(ctx, id)).toBe(true);
      expect(await isMemoryReadableFresh(ctx, id)).toBe(false);
      expect(await isMemoryReadableCached(ctx, id)).toBe(false);
      expect(await canWriteToMemory(db, userAuth(w.admin!), id)).toBe(false);
    } finally {
      await db.orgMember.update({ where: { organizationId_userId: { organizationId: w.org!, userId: w.admin! } }, data: { role: 'ADMIN' } });
    }
  });

  // #6153 follow-up (survivor s1-h379-fresh-keeptx of the access-rules mutant run): the fresh recheck must drop EVERY request
  // memo, the nested App-fold memo (`appDerivedMemoryIdCache`) as well as `memoryReadCache`, also when it is given a
  // transaction. An App member reads the App's team space through the fold; once the membership is gone, a recheck that kept
  // the nested memo would still answer from it.
  it('an App-derived answer: the fresh recheck drops the nested fold memo too, inside a transaction and outside one', async () => {
    const member = (await db.user.create({ data: { handle: `${tag}-member`, email: `${tag}-member@example.test`, roles: ['READER'] } })).id;
    const team = await mem('app:team', { class: 'app', appId: w.app, organizationId: w.org, sharedMemoryOfAgentId: w.agentHeld });
    await db.appMember.create({ data: { appId: w.app!, userId: member, role: 'member' } });
    const ctx = ctxOf(userAuth(member));
    try {
      expect(await isMemoryReadableCached(ctx, team)).toBe(true);
      expect(await ctx.appDerivedMemoryIdCache).toContain(team); // the answer came through the App fold, and is memoized
      await db.appMember.deleteMany({ where: { appId: w.app!, userId: member } });
      expect(await isMemoryReadableCached(ctx, team)).toBe(true); // the memo replays
      expect(await inRolledBackTx((tx) => isMemoryReadableFresh(ctx, team, tx))).toBe(false);
      expect(await isMemoryReadableFresh(ctx, team)).toBe(false);
      expect(await isMemoryReadableCached(ctx, team)).toBe(false);
    } finally {
      await db.appMember.deleteMany({ where: { appId: w.app!, userId: member } });
    }
  });

  it('the strict owner\'s hold: a revoked subscription is seen by the next check and the next batch', async () => {
    const id = w.legacy!;
    expect([await canWriteToMemory(db, run, id), (await filterReadableMemoryIds(db, run, [id])).has(id)]).toEqual([true, true]);
    await db.agentSubscription.update({ where: { userId_agentId: { userId: w.owner!, agentId: w.agentHeld! } }, data: { revokedAt: new Date() } });
    try {
      expect([await canWriteToMemory(db, run, id), await canReadMemory(db, run, id), (await filterReadableMemoryIds(db, run, [id])).has(id)])
        .toEqual([false, false, false]);
    } finally {
      await db.agentSubscription.update({ where: { userId_agentId: { userId: w.owner!, agentId: w.agentHeld! } }, data: { revokedAt: null } });
    }
  });
});
