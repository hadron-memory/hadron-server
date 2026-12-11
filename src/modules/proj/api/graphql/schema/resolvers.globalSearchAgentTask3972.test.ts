/**
 * #3972 (follow-up to #3945 / PR #3964 §10 F1-F3) — pins for the agentTask global search:
 *  1. an impersonated session reaches task hits only through the shared org (cor:acl:100:03, cor:acl:040:07);
 *  2. the gate's catch arm: a typed GraphQLError reads as denied, anything else propagates;
 *  3. the candidate-App scope is a superset of every arm the gate admits, and the gate still decides each App;
 *  4. a caller's hits and `total` do not depend on how many other tenants' Apps match.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { ADAPTERS, taskSearchLimits, taskUrnTerm, type AdapterCtx } from '../../../../platform/lib/global-search/entities.js';
import { globalSearch } from '../../../../platform/lib/global-search/index.js';
import type { SearchPrincipal } from '../../../../platform/lib/global-search/types.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { taskAppScopeFor, taskReadGateFor } from '../../../../platform/api/graphql/schema/resolvers.query.globalSearch.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let suffix: string;
let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let target: { id: string };
let stranger: { id: string };

const userCtx = (u: { id: string }): Context => ({ db, userId: u.id, roles: ['READER'] });
const impCtx = (u: { id: string }, org: string): Context =>
  ({ db, userId: u.id, roles: ['READER'], impersonation: { sessionId: 's', actorUserId: 'adm', orgId: org, expiresAt: new Date(Date.now() + 3600e3) } }) as any;
const search = (ctx: Context, query: string) => Q.globalSearch({}, { query, entityTypes: ['agentTask'] }, ctx);
const ids = (r: { hits: Array<{ id: string }> }) => r.hits.map((h) => h.id).sort();
const mkUser = (n: number, tag: string) =>
  db.user.create({ data: { id: generateId(), githubId: 99_500 + n, githubUsername: `${tag}-${suffix}`, roles: ['READER'] }, select: { id: true } });
const mkOrgApp = (org: { id: string; urn: string }, name: string, idPrefix = '') =>
  db.app.create({ data: { id: `${idPrefix}${generateId()}`.slice(0, 32), organizationId: org.id, name, urn: `${org.urn}:${name}-${generateId()}` } });
// Tasks are inserted directly so the fixture does not depend on who may create them.
const mkTask = async (appId: string, createdBy: string, title: string) =>
  db.agentTask.create({ data: { id: generateId(), appId, title, createdBy, ownerUserId: createdBy } as any, select: { id: true } });
const gateOnly = (gate: (appId: string) => Promise<boolean>): SearchPrincipal => ({
  viewerUserId: target.id,
  isPlatformAdmin: false,
  accessibleMemoryIds: [],
  orgIds: [],
  viewerOrgIds: [],
  taskReadGate: gate,
});

beforeEach(async () => {
  await cleanDb(db);
  suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  orgA = await db.organization.create({ data: { id: generateId(), name: 'a', urn: `org-a-${suffix}.com` } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'b', urn: `org-b-${suffix}.com` } });
  target = await mkUser(1, 'target');
  stranger = await mkUser(2, 'stranger');
});

describe('impersonation reaches task hits only through the shared org (#3972 item 1; cor:acl:100:03, cor:acl:040:07)', () => {
  /** Three Apps the target participates in, each with one matching task. */
  async function threeApps() {
    const shared = await mkOrgApp(orgA, 'shared');
    const otherOrg = await mkOrgApp(orgB, 'other');
    const own = await db.app.create({ data: { id: generateId(), ownerUserId: target.id, name: 'own', urn: `u-${generateId()}:own` } as any });
    await db.appMember.createMany({ data: [{ appId: shared.id, userId: target.id, role: 'member' }, { appId: otherOrg.id, userId: target.id, role: 'member' }] });
    return {
      shared,
      otherOrg,
      own,
      tShared: await mkTask(shared.id, target.id, 'pinzebra shared'),
      tOther: await mkTask(otherOrg.id, target.id, 'pinzebra other org'),
      tOwn: await mkTask(own.id, target.id, 'pinzebra personal'),
    };
  }

  it('the gate itself: the shared-org App reads, another org of the target and the personally-owned App do not', async () => {
    const t = await threeApps();
    const own = await taskReadGateFor(userCtx(target));
    expect([await own(t.shared.id), await own(t.otherOrg.id), await own(t.own.id)]).toEqual([true, true, true]);
    const gate = taskReadGateFor(impCtx(target, orgA.id));
    expect(await gate(t.shared.id)).toBe(true);
    expect(await gate(t.otherOrg.id)).toBe(false);
    expect(await gate(t.own.id)).toBe(false);
  });

  it('the candidate scope under impersonation holds only the shared org\'s Apps', async () => {
    const t = await threeApps();
    const plain = await db.app.findMany({ where: (await taskAppScopeFor(userCtx(target), false)) as any, select: { id: true } });
    expect(plain.map((a) => a.id).sort()).toEqual([t.shared.id, t.otherOrg.id, t.own.id].sort());
    const imp = await db.app.findMany({ where: (await taskAppScopeFor(impCtx(target, orgA.id), false)) as any, select: { id: true } });
    expect(imp.map((a) => a.id)).toEqual([t.shared.id]);
  });

  it('end to end: only the shared-org task is a hit, and total agrees', async () => {
    const t = await threeApps();
    const r = await search(impCtx(target, orgA.id), 'pinzebra');
    expect(ids(r)).toEqual([t.tShared.id]);
    expect(r.total).toBe(1);
    const plain = await search(userCtx(target), 'pinzebra');
    expect(ids(plain)).toEqual([t.tShared.id, t.tOther.id, t.tOwn.id].sort());
  });
});

describe('the gate\'s catch arm (#3972 item 2)', () => {
  it('a typed GraphQLError denies that App only: its task is in neither hits nor total, and the search succeeds', async () => {
    const ok = await mkOrgApp(orgA, 'ok');
    const refused = await mkOrgApp(orgA, 'refused');
    const tOk = await mkTask(ok.id, target.id, 'catchzebra ok');
    await mkTask(refused.id, target.id, 'catchzebra refused');
    const gate = vi.fn(async (appId: string) => {
      if (appId === refused.id) throw new GraphQLError('refused', { extensions: { code: 'FORBIDDEN' } });
      return true;
    });
    const r = await globalSearch(db, { query: 'catchzebra', entityTypes: ['agentTask'], fields: ['name'] }, gateOnly(gate));
    expect(gate).toHaveBeenCalledWith(refused.id);
    expect(ids(r)).toEqual([tOk.id]);
    expect(r.total).toBe(1);
  });

  // #3950 (§10 F1 on PR #5973): the App-only URN fetch carries the admitted-App filter. A refused App that the
  // candidate scope admits beside an admitted one must stay out of hits and total; the URN matrix cannot see this,
  // because with no App admitted the search returns before any fetch.
  it('URN: an App-only URN match next to an admitted App leaves the refused App out of hits and total', async () => {
    const ok = await mkOrgApp(orgA, 'ok');
    const refused = await mkOrgApp(orgA, 'refused');
    await mkTask(ok.id, target.id, 'x ok');
    await mkTask(refused.id, target.id, 'x refused');
    const okIds = (await db.agentTask.findMany({ where: { appId: ok.id }, select: { id: true } })).map((t) => t.id).sort();
    const root = ok.urn.slice(0, ok.urn.lastIndexOf(':'));
    // The two URNs share the root (the whole URN up to its last `:`) and differ in the tail, so a match on the root alone cannot tell them apart (#5977 blind F1).
    expect(refused.urn.slice(0, refused.urn.lastIndexOf(':'))).toBe(root);
    expect(refused.urn.slice(refused.urn.lastIndexOf(':'))).not.toBe(ok.urn.slice(ok.urn.lastIndexOf(':')));
    const gate = vi.fn(async (appId: string) => {
      if (appId === refused.id) throw new GraphQLError('refused', { extensions: { code: 'FORBIDDEN' } });
      return true;
    });
    for (const q of [root + ':', root]) {
      // A mock keeps its calls across iterations: clear it so each query proves the gate ran for ITS search (#5977 blind F2).
      gate.mockClear();
      const r = await globalSearch(db, { query: q, entityTypes: ['agentTask'], fields: ['urn'] }, gateOnly(gate));
      expect(gate).toHaveBeenCalledWith(refused.id);
      expect(ids(r), q).toEqual(okIds);
      expect(r.total, q).toBe(okIds.length);
    }
  });

  it('any other error propagates and fails the search; it is never read as "denied"', async () => {
    const a = await mkOrgApp(orgA, 'a');
    await mkTask(a.id, target.id, 'catchzebra');
    const boom = new Error('database went away');
    await expect(
      globalSearch(db, { query: 'catchzebra', entityTypes: ['agentTask'], fields: ['name'] }, gateOnly(async () => { throw boom; })),
    ).rejects.toThrow(/database went away/);
  });
});

describe('the candidate scope keeps every arm the gate admits, and the gate still decides each App (#3972 items 3-4)', () => {
  it('a readable task is found through each arm: owned App, AppMember App, org CONTRIBUTOR App, bound worker App', async () => {
    const owned = await db.app.create({ data: { id: generateId(), ownerUserId: target.id, name: 'owned', urn: `u-${generateId()}:owned` } as any });
    const member = await mkOrgApp(orgB, 'member');
    await db.appMember.create({ data: { appId: member.id, userId: target.id, role: 'member' } });
    const contribOrg = await db.organization.create({ data: { id: generateId(), name: 'c', urn: `org-c-${suffix}.com` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: contribOrg.id, userId: target.id, role: 'CONTRIBUTOR' } });
    const viaOrg = await mkOrgApp(contribOrg, 'viaorg');
    const want = [
      (await mkTask(owned.id, target.id, 'armzebra owned')).id,
      (await mkTask(member.id, target.id, 'armzebra member')).id,
      (await mkTask(viaOrg.id, target.id, 'armzebra via org')).id,
    ].sort();
    expect(ids(await search(userCtx(target), 'armzebra'))).toEqual(want);

    // The bound worker arm: the worker's own App only, whatever its holder could otherwise read.
    const agent = await M.createAgent({}, { orgRef: orgA.id, name: 'Agent' }, { db, userId: (await ownerOf(orgA)).id, roles: ['READER'] });
    const wApp = await mkOrgApp(orgA, 'wapp');
    await db.appMember.create({ data: { appId: wApp.id, userId: target.id, role: 'member' } });
    const tW = await mkTask(wApp.id, target.id, 'armzebra worker app');
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: wApp.id, agentId: agent.id, name: 'W', slug: 'w' }, select: { id: true } });
    const r = await runAsActor({ workerId: worker.id, agentId: agent.id }, () => search(userCtx(target), 'armzebra'));
    expect(ids(r)).toEqual([tW.id]);
  });

  it('the gate decides each candidate: a retired worker\'s App is its candidate, yet it contributes nothing to hits or total', async () => {
    const agent = await M.createAgent({}, { orgRef: orgA.id, name: 'Agent' }, { db, userId: (await ownerOf(orgA)).id, roles: ['READER'] });
    const wApp = await mkOrgApp(orgA, 'wapp');
    await db.appMember.create({ data: { appId: wApp.id, userId: target.id, role: 'member' } });
    await mkTask(wApp.id, target.id, 'gatezebra worker app');
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: wApp.id, agentId: agent.id, name: 'W', slug: 'w' }, select: { id: true } });
    const asWorker = () => runAsActor({ workerId: worker.id, agentId: agent.id }, () => search(userCtx(target), 'gatezebra'));
    expect((await asWorker()).total).toBe(1);
    await db.worker.update({ where: { id: worker.id }, data: { retiredAt: new Date() } });
    const r = await asWorker();
    expect(r.hits).toEqual([]);
    expect(r.total).toBe(0);
  });

  it('hits and total are the same whether zero or many non-candidate Apps match, even when they sort before the readable App', async () => {
    const mine = await mkOrgApp(orgA, 'mine', 'ffffffff');
    await db.appMember.create({ data: { appId: mine.id, userId: target.id, role: 'member' } });
    const tMine = await mkTask(mine.id, target.id, 'tenantzebra mine');
    const before = await search(userCtx(target), 'tenantzebra');
    const saved = { ...taskSearchLimits };
    // A scan bound far below the number of outsider Apps: a walk over them would exhaust it before reaching `mine`.
    Object.assign(taskSearchLimits, { page: 2, admittedApps: 1, maxScanned: 4 });
    try {
      for (let i = 0; i < 12; i++) {
        const a = await mkOrgApp(orgB, `o${i}`, `0000000${i}`);
        await db.appMember.create({ data: { appId: a.id, userId: stranger.id, role: 'member' } });
        await mkTask(a.id, stranger.id, 'tenantzebra outsider');
      }
      const after = await search(userCtx(target), 'tenantzebra');
      expect(ids(after)).toEqual(ids(before));
      expect(ids(after)).toEqual([tMine.id]);
      expect(after.total).toBe(before.total);
      expect(after.total).toBe(1);
    } finally {
      Object.assign(taskSearchLimits, saved);
    }
  });
});

async function ownerOf(org: { id: string }): Promise<{ id: string }> {
  const u = await mkUser(7, 'orgowner');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: u.id, role: 'ADMIN' } });
  return u;
}


// ---- #5977: the pins the #5973 seats found missing ----------------------------------------------------------------

const adapterCtx = (db0: AdapterCtx['db'], gate: (appId: string) => Promise<boolean>, q: string, fields: string[], cap: number): AdapterCtx =>
  ({ db: db0, principal: gateOnly(gate), q, urnTerm: q, fields: new Set(fields), cap, degraded: [] }) as unknown as AdapterCtx;
/** A db whose `agentTask.findMany` calls are recorded; everything else is the real client. */
function recordingDb(calls: Array<Record<string, any>>): AdapterCtx['db'] {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'agentTask') return Reflect.get(target, prop, receiver);
      return new Proxy(target.agentTask, {
        get(t, p, r) {
          if (p !== 'findMany') return Reflect.get(t, p, r);
          return (args: Record<string, any>) => {
            calls.push(args);
            return (t as any).findMany(args);
          };
        },
      });
    },
  }) as AdapterCtx['db'];
}
const allow = async () => true;
/** The App-only URN fetch: the one task query that excludes the ids already fetched. */
const isBroadFetch = (c: Record<string, any>) => c.where?.AND?.some((w: any) => w.id?.notIn) === true;
const mkHandled = (appId: string, id: string, handle: string, title: string) =>
  db.agentTask.create({ data: { id, appId, title, handle, taskNumber: Number(handle.slice(2)), createdBy: target.id, ownerUserId: target.id } as any, select: { id: true } });

describe('taskUrnTerm: which prefix is stripped (#5977 F3, F1; cor:api:050 names only the hrn:/urn: scheme prefix)', () => {
  it('strips the hrn:/urn: scheme with the agenttask type, in any case and with doubled colons, and collapses separators', () => {
    expect(taskUrnTerm('hrn:agenttask:acme.com:app:at3.4')).toBe('acme.com:app:at3.4');
    expect(taskUrnTerm('URN::AgentTask::acme.com::app::AT3.4')).toBe('acme.com:app:AT3.4');
  });

  it('a bare agenttask: term is NOT stripped: it is searched as the text it is', () => {
    expect(taskUrnTerm('agenttask:acme.com:app:at3.4')).toBe('agenttask:acme.com:app:at3.4');
  });

  it('keeps the case of the term: case-insensitivity belongs to the matchers, and an upper-case query still finds the task', async () => {
    const app = await mkOrgApp(orgA, 'casezebra');
    const t = await mkHandled(app.id, generateId(), 'AT51', 'plain');
    const r = await globalSearch(db, { query: `HRN:AGENTTASK:${app.urn.toUpperCase()}:AT51`, entityTypes: ['agentTask'], fields: ['urn'] }, gateOnly(allow));
    expect(ids(r)).toEqual([t.id]);
  });

  it('a bare agenttask: query matches nothing, since no served URN contains the type text', async () => {
    const app = await mkOrgApp(orgA, 'barezebra');
    await mkHandled(app.id, generateId(), 'AT52', 'plain');
    const r = await globalSearch(db, { query: `agenttask:${app.urn}:AT52`, entityTypes: ['agentTask'], fields: ['urn'] }, gateOnly(allow));
    expect(r.hits).toEqual([]);
    expect(r.total).toBe(0);
  });
});

describe('the App-only URN fetch is bounded by the room the direct candidates leave (#5977 local F2)', () => {
  it('cap direct rows leave no room: no App-only fetch is made, and the candidates are the direct ones', async () => {
    const direct = await mkOrgApp(orgA, 'roomdirect');
    const wide = await mkOrgApp(orgA, 'roomzebra');
    for (let i = 0; i < 3; i++) await mkTask(direct.id, target.id, `roomzebra direct ${i}`);
    for (let i = 0; i < 5; i++) await mkTask(wide.id, target.id, `unrelated ${i}`);
    const calls: Array<Record<string, any>> = [];
    const hits = await ADAPTERS.agentTask(adapterCtx(recordingDb(calls), allow, 'roomzebra', ['name', 'urn'], 3));
    expect(hits).toHaveLength(3);
    expect(hits.every((h) => h.name!.startsWith('roomzebra direct'))).toBe(true);
    // Exact and direct only: no App-only (`id notIn`) fetch, whatever shape its predicate takes (#5977 blind P2).
    expect(calls.filter(isBroadFetch)).toEqual([]);
    expect(calls).toHaveLength(3); // the admitted-App page, exact and direct
  });

  it('with one slot left, the App-only fetch takes exactly that one', async () => {
    const direct = await mkOrgApp(orgA, 'roomdirect');
    const wide = await mkOrgApp(orgA, 'roomzebra');
    for (let i = 0; i < 3; i++) await mkTask(direct.id, target.id, `roomzebra direct ${i}`);
    for (let i = 0; i < 5; i++) await mkTask(wide.id, target.id, `unrelated ${i}`);
    const calls: Array<Record<string, any>> = [];
    const hits = await ADAPTERS.agentTask(adapterCtx(recordingDb(calls), allow, 'roomzebra', ['name', 'urn'], 4));
    const broadCalls = calls.filter(isBroadFetch);
    expect(broadCalls).toHaveLength(1);
    expect(broadCalls[0]!.take).toBe(1);
    // #6013: the direct admission page, exact, direct, the broad admission page (its own walk) and the one App-only fetch.
    expect(calls).toHaveLength(5);
    expect(hits).toHaveLength(4);
    // The one slot goes to a task of the App-only fixture, not to another direct row.
    const wideIds = (await db.agentTask.findMany({ where: { appId: wide.id }, select: { id: true } })).map((t) => t.id);
    const extra = hits.filter((h) => !h.name!.startsWith('roomzebra direct'));
    expect(extra).toHaveLength(1);
    expect(wideIds).toContain(extra[0]!.id);
  });
});

describe('fields name + urn: App-only URN matches rank against name hits (#5977 F7)', () => {
  it('a title PREFIX hit (tier 2 x 0.9) outranks App-only substring matches (tier 1 x 1.0), which all stay; fields [urn] drops the title hit', async () => {
    const wide = await mkOrgApp(orgA, 'mixzebra');
    const other = await mkOrgApp(orgA, 'elsewhere');
    const w1 = await mkTask(wide.id, target.id, 'plain one');
    const w2 = await mkTask(wide.id, target.id, 'plain two');
    const named = await mkTask(other.id, target.id, 'mixzebra named');
    const both = await globalSearch(db, { query: 'mixzebra', entityTypes: ['agentTask'], fields: ['name', 'urn'] }, gateOnly(allow));
    expect(ids(both)).toEqual([w1.id, w2.id, named.id].sort());
    expect(both.hits.map((h) => h.matchedField)).toEqual(['name', 'urn', 'urn']);
    expect(both.hits[0]!.id).toBe(named.id);
    expect(both.total).toBe(3);
    const urnOnly = await globalSearch(db, { query: 'mixzebra', entityTypes: ['agentTask'], fields: ['urn'] }, gateOnly(allow));
    expect(ids(urnOnly)).toEqual([w1.id, w2.id].sort());
  });
});

describe('the candidate budget when exact and direct fetches each take up to cap (#5977 F8)', () => {
  it('the exact and direct fetches each take cap rows and overlap: hits stop at cap, never repeat a task, and the exact handles stay first', async () => {
    const apps = [];
    for (let i = 0; i < 4; i++) apps.push(await mkOrgApp(orgA, `capapp${i}`));
    // Exact handle `AT8` in four Apps: the lowest-id one (e0) is also the direct fetch's first row, the others have the highest ids.
    const e0 = await mkHandled(apps[0]!.id, '0'.repeat(32), 'AT8', 'plain e0');
    const e1 = await mkHandled(apps[1]!.id, 'f'.repeat(31) + '1', 'AT8', 'plain e1');
    const e2 = await mkHandled(apps[2]!.id, 'f'.repeat(31) + '2', 'AT8', 'plain e2');
    await mkHandled(apps[3]!.id, 'f'.repeat(31) + '3', 'AT8', 'plain e3');
    // Direct rows (handle contains the query) with low ids, after e0: the direct fetch is e0, d1, d2.
    for (let i = 1; i <= 3; i++) await mkHandled(apps[0]!.id, `000${i}`.padEnd(32, '0'), `AT8${i}`, `plain d${i}`);
    const calls: Array<Record<string, any>> = [];
    const hits = await ADAPTERS.agentTask(adapterCtx(recordingDb(calls), allow, 'at8', ['name'], 3));
    // Both fetches ask for cap rows; between them (e0, e1, e2) + (e0, d1, d2) they hold five distinct tasks, more than cap, with e0 in both.
    const exactCall = calls.find((c) => c.where?.AND?.some((w: any) => w.handle?.equals !== undefined));
    const directCall = calls.find((c) => c.where?.AND?.some((w: any) => Array.isArray(w.OR) && w.OR.some((o: any) => o.handle || o.title)));
    expect(exactCall!.take).toBe(3);
    expect(directCall!.take).toBe(3);
    expect(hits).toHaveLength(3);
    expect(new Set(hits.map((h) => h.id)).size).toBe(3);
    expect([...hits.map((h) => h.id)].sort()).toEqual([e0.id, e1.id, e2.id].sort());
  });

  it('an exact handle outside the capped direct fetch still comes first, with the top score (original F8 case)', async () => {
    const app = await mkOrgApp(orgA, 'capapp');
    // Direct rows (handle contains the query) take the lowest ids; the exact-handle task has the highest id, so only
    // the exact fetch can reach it and only its position ahead of the direct rows keeps it inside the cap.
    for (let i = 0; i < 4; i++) await mkHandled(app.id, `0000000${i}`.padEnd(32, '0'), `AT8${i}`, `plain ${i}`);
    const exact = await mkHandled(app.id, 'f'.repeat(32), 'AT8', 'plain exact');
    const hits = await ADAPTERS.agentTask(adapterCtx(db, allow, 'at8', ['name'], 3));
    expect(hits).toHaveLength(3);
    expect(new Set(hits.map((h) => h.id)).size).toBe(3);
    expect(hits[0]!.id).toBe(exact.id);
    // The exact handle's score is strictly above every other hit's: a tie would also leave it first under a stable sort.
    const others = hits.filter((h) => h.id !== exact.id);
    expect(others).toHaveLength(2);
    for (const h of others) expect(hits[0]!.score).toBeGreaterThan(h.score);
  });

  it('a task both fetches return appears once, inside the capped output window', async () => {
    const a1 = await mkOrgApp(orgA, 'dedupeapp1');
    const a2 = await mkOrgApp(orgA, 'dedupeapp2');
    // Exact fetch: e0, e1. Direct fetch (lowest ids): e0, d1, d2. Exact rows come first, so without deduplication the list is e0, e1, e0, d1, d2.
    const e0 = await mkHandled(a1.id, '0'.repeat(32), 'AT6', 'plain e0');
    const e1 = await mkHandled(a2.id, 'f'.repeat(32), 'AT6', 'plain e1');
    const d1 = await mkHandled(a1.id, '0001'.padEnd(32, '0'), 'AT61', 'plain d1');
    await mkHandled(a1.id, '0002'.padEnd(32, '0'), 'AT62', 'plain d2');
    const hits = await ADAPTERS.agentTask(adapterCtx(db, allow, 'at6', ['name'], 3));
    expect(hits.map((h) => h.id)).toEqual([e0.id, e1.id, d1.id]);
  });

  it('through globalSearch, total is bounded by the cap and pages are consistent and disjoint', async () => {
    const app = await mkOrgApp(orgA, 'pageapp');
    const rows = Array.from({ length: 205 }, (_, i) => ({
      id: generateId(), appId: app.id, title: `plain ${i}`, handle: `AT${7000 + i}`, taskNumber: 7000 + i, createdBy: target.id, ownerUserId: target.id,
    }));
    await db.agentTask.createMany({ data: rows as any });
    // One exact-handle task (`AT7`) in another App with the highest id: only the exact fetch reaches it, so exact and direct candidates together exceed the cap.
    const other = await mkOrgApp(orgA, 'pageapp2');
    const exact = await mkHandled(other.id, 'f'.repeat(32), 'AT7', 'plain exact');
    const page = (offset: number) => globalSearch(db, { query: 'at7', entityTypes: ['agentTask'], fields: ['name'], limit: 100, offset }, gateOnly(allow));
    const [p1, p2, p3] = [await page(0), await page(100), await page(200)];
    // 206 tasks match (205 direct, one exact), the fetch stops at the per-entity cap (200), and every page reports that one total.
    expect(p1.total).toBe(200);
    expect(p2.total).toBe(200);
    expect(p3.total).toBe(200);
    expect(p1.hits).toHaveLength(100);
    expect(p2.hits).toHaveLength(100);
    expect(p3.hits).toEqual([]);
    const all = [...p1.hits, ...p2.hits].map((h) => h.id);
    expect(new Set(all).size).toBe(200);
    // The exact handle is first on the first page and appears once across the pages.
    expect(p1.hits[0]!.id).toBe(exact.id);
    expect(all.filter((id) => id === exact.id)).toHaveLength(1);
  });
});
