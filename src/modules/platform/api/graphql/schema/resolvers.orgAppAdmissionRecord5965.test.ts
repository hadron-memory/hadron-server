/**
 * #5965 (follow-up of #5761, #5952): the member-only decision for an organization's App is taken where the App is admitted,
 * from the statement that admits it, and carried on the object that read returns. It costs no membership statement beyond
 * the admission's own; it is never cached across reads, so a revocation committed between two reads is judged on the second.
 *
 * Red on main: pins 1-4 (statement counts). Green on main and at the head: pins 5-10 (the behaviours the record must not move).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { appAdmissionOf, memberOnlyFromAdmission, recordAppAdmission } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let ops: string[] = [];
const counted = db.$extends({
  query: { $allModels: { async $allOperations({ model, operation, args, query }) { ops.push(`${model}.${operation}`); return query(args); } } },
});
const membershipOps = () => ops.filter((o) => (o.startsWith('OrgMember.') || o.startsWith('AppMember.')) && !o.endsWith('.count')); // a count is memberCount's own read, not a decision
const countOf = (name: string) => ops.filter((o) => o === name).length;

const as = (userId: string, over: Partial<Context> = {}): Context => ({ db: counted as never, userId, roles: ['READER'], ...over }) as Context;
const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });

const apollo = new ApolloServer<Context>({ typeDefs, resolvers });
async function run(query: string, ctx: Context) {
  ops = [];
  const res = await apollo.executeOperation({ query }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult;
}

let orgId: string, orgUrn: string, otherOrgId: string;
let apps: Array<{ id: string; urn: string }> = [];
let reader: { id: string }, orgAdmin: { id: string }, cook: { id: string }, boss: { id: string }, platform: { id: string }, readerCook: { id: string };
let agentId: string, agentUrn: string;

async function addApp(i: number, organizationId = orgId) {
  const app = await db.app.create({ data: { id: generateId(), name: `app${i}`, urn: `${orgUrn}:app${i}`, organizationId } });
  await createDbAppAgent(db, app.id, agentId);
  await createDbAppMember(db, app.id, cook.id, 'cook');
  await createDbAppMember(db, app.id, boss.id, 'owner');
  await createDbAppMember(db, app.id, readerCook.id, 'cook');
  return app;
}

beforeEach(async () => {
  await cleanDb(db);
  [reader, orgAdmin, cook, boss, platform, readerCook] = await Promise.all(['arreader', 'aradmin', 'arcook', 'arboss', 'arplat', 'arreadercook'].map(user));
  orgUrn = `arorg-${generateId().slice(-6)}`;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'ArOrg', urn: orgUrn } })).id;
  otherOrgId = (await db.organization.create({ data: { id: generateId(), name: 'ArOther', urn: `${orgUrn}-o` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: reader.id, role: 'READER' } as never });
  await db.orgMember.create({ data: { organizationId: orgId, userId: orgAdmin.id, role: 'ADMIN' } as never });
  await db.orgMember.create({ data: { organizationId: orgId, userId: readerCook.id, role: 'READER' } as never });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'ArAg', urn: `${orgUrn}:arag`, organizationId: orgId, visibility: 'PUBLIC' } });
  agentId = agent.id;
  agentUrn = agent.urn;
  apps = [];
  for (let i = 0; i < 3; i++) apps.push(await addApp(i));
});

const rootReads = (n: number, sel: string) => `query{${apps.slice(0, n).map((a, i) => `a${i}:app(ref:"${a.id}"){${sel}}`).join(' ')}}`;

describe('#5965 the member-only decision costs no statement beyond admission (red on main)', () => {
  it('1. an organization member: N root reads make exactly N membership reads, for N = 1 and 3', async () => {
    for (const n of [1, 3]) {
      const res = await run(rootReads(n, 'id agents{id}'), as(reader.id));
      expect(res.errors).toBeUndefined();
      expect((res.data as any).a0.agents).toHaveLength(1); // served, so the withhold really was asked
      expect(membershipOps(), `N=${n}: ${membershipOps().join(',')}`).toHaveLength(n);
    }
  });

  it('2. an outside owner-role member: N root reads make 2N membership reads (the organization arm\'s denial and the member arm)', async () => {
    for (const n of [1, 3]) {
      const res = await run(rootReads(n, 'id agents{id}'), as(boss.id));
      expect(res.errors).toBeUndefined();
      expect((res.data as any).a0.agents).toHaveLength(1);
      expect(membershipOps(), `N=${n}: ${membershipOps().join(',')}`).toHaveLength(2 * n);
    }
  });

  it('3. Organization.apps: the membership reads do not grow with the number of Apps', async () => {
    const q = `query{organization(ref:"${orgId}"){apps{id agents{id} appAgents{agent{id}}}}}`;
    const counts: number[] = [];
    for (const n of [1, 3]) {
      await db.app.updateMany({ where: { id: { in: apps.map((a) => a.id) } }, data: { deletedAt: new Date() } });
      await db.app.updateMany({ where: { id: { in: apps.slice(0, n).map((a) => a.id) } }, data: { deletedAt: null } });
      const res = await run(q, as(reader.id));
      expect(res.errors).toBeUndefined();
      expect((res.data as any).organization.apps).toHaveLength(n);
      expect((res.data as any).organization.apps[0].agents).toHaveLength(1);
      counts.push(membershipOps().length);
    }
    expect(counts[1], `1 App: ${counts[0]}, 3 Apps: ${counts[1]}`).toBe(counts[0]);
  });

  it('4. Agent.appAgents reads the caller\'s organizations once', async () => {
    const res = await run(`query{agent(ref:"${agentId}"){appAgents{agent{id} app{id agents{id}}}}}`, as(reader.id));
    expect(res.errors).toBeUndefined();
    expect((res.data as any).agent.appAgents).toHaveLength(3);
    expect((res.data as any).agent.appAgents[0].app.agents).toHaveLength(1);
    // the Agent's own read gate may read membership too; the lists' reads are the `findMany` ones
    expect(countOf('OrgMember.findMany'), ops.join(',')).toBe(1);
  });
});

describe('#5965 Query.apps', () => {
  it('11. an organization member and an outside member: the list records its admissions, and the withhold costs no read per App', async () => {
    const q = `query{apps{items{id agents{id}}}}`;
    const asReader = await run(q, as(reader.id));
    expect(asReader.errors).toBeUndefined();
    const readerItems = (asReader.data as any).apps.items;
    expect(readerItems).toHaveLength(3);
    for (const i of readerItems) expect(i.agents).toHaveLength(1);
    const readerReads = membershipOps().length;
    await addApp(7);
    await run(q, as(reader.id));
    expect(membershipOps().length, 'a 4th App adds no membership read').toBe(readerReads);
    const asCook = await run(q, as(cook.id));
    const cookItems = (asCook.data as any).apps.items;
    expect(cookItems).toHaveLength(4);
    for (const i of cookItems) expect(i.agents).toBeNull(); // an outside plain member: withheld
    const asBoss = await run(q, as(boss.id));
    for (const i of (asBoss.data as any).apps.items) expect(i.agents).toHaveLength(1); // an outside owner-role member: the manager's view
  });
});

describe('#5965 the scalar columns and the nested organization', () => {
  it('13. a withheld scalar column is decided from the record: no read beyond the gate, null for an outside plain member', async () => {
    const q = rootReads(3, 'id policy sessionTimeoutSeconds');
    const asReader = await run(q, as(reader.id));
    expect(asReader.errors).toBeUndefined();
    expect(membershipOps(), membershipOps().join(',')).toHaveLength(3); // the gates' own, one per root read
    const asCook = await run(rootReads(1, 'id policy sessionTimeoutSeconds sweepMode'), as(cook.id));
    expect((asCook.data as any).a0.id).toBe(apps[0].id);
    expect((asCook.data as any).a0.policy).toBeNull();
    expect((asCook.data as any).a0.sessionTimeoutSeconds).toBeNull();
    expect((asCook.data as any).a0.sweepMode).toBeNull();
    const asBoss = await run(rootReads(1, 'id sessionTimeoutSeconds'), as(boss.id));
    expect((asBoss.data as any).a0.sessionTimeoutSeconds, 'the manager view keeps it').not.toBeNull();
  });

  it('14. an outside owner-role member reads the Apps through Agent.appAgents with the manager\'s view; a plain member is not offered them', async () => {
    const q = `query{agent(ref:"${agentId}"){appAgents{app{id agents{id} sessionTimeoutSeconds}}}}`;
    const asBoss = await run(q, as(boss.id));
    expect(asBoss.errors).toBeUndefined();
    const rows = (asBoss.data as any).agent.appAgents;
    expect(rows).toHaveLength(3);
    for (const r of rows) { expect(r.app.agents).toHaveLength(1); expect(r.app.sessionTimeoutSeconds).not.toBeNull(); }
    const asCook = await run(q, as(cook.id));
    expect((asCook.data as any)?.agent?.appAgents ?? []).toHaveLength(0);
  });
});

describe('#5965 the record belongs to one read of one context', () => {
  it('12. another context never reads it, and a field resolver fed another context decides afresh', async () => {
    const row = { id: apps[0].id };
    const mine = as(cook.id);
    recordAppAdmission(mine, row, { via: 'organization', ownerRoleMember: false });
    expect(appAdmissionOf(mine, row)).toEqual({ via: 'organization', ownerRoleMember: false });
    expect(appAdmissionOf(as(cook.id), row), 'a different context object').toBeUndefined();
    expect(appAdmissionOf(mine, { id: apps[0].id }), 'a different object with the same id').toBeUndefined();
    // the decision itself: member-only unless an owner-role member, and false for a credential with no user or an impersonation
    expect(memberOnlyFromAdmission(mine, { via: 'member', ownerRoleMember: false })).toBe(true);
    expect(memberOnlyFromAdmission(mine, { via: 'member', ownerRoleMember: true })).toBe(false);
    expect(memberOnlyFromAdmission(as(cook.id, { impersonation: { orgId, userId: cook.id } as never }), { via: 'member', ownerRoleMember: false })).toBe(false);
    // an object recorded for one context's read and handed to a field resolver of another is decided by today's path:
    // the outside plain member is withheld there too, and an organization reader is not
    const viaOther = await run(rootReads(1, 'agents{id}'), as(cook.id));
    expect((viaOther.data as any).a0.agents).toBeNull();
    // the recorded parent itself, handed to the real field resolver with another context
    const rec = { ...apps[0] } as any;
    recordAppAdmission(mine, rec, { via: 'organization', ownerRoleMember: false });
    const other = as(cook.id);
    expect(appAdmissionOf(other, rec)).toBeUndefined();
    const agentsOf = (resolvers as any).App.agents as (a: unknown, args: unknown, c: Context) => Promise<unknown>;
    expect(await agentsOf(rec, {}, other), 'the outside plain member is withheld by a fresh decision, not the foreign record').toBeNull();
  });
});

describe('#5965 unchanged behaviours (green on main and at the head)', () => {
  it('5. a revocation between two reads is judged on the second (root and list)', async () => {
    const ctx = as(readerCook.id);
    const root = `query{app(ref:"${apps[0].id}"){agents{id} memberCount}}`;
    const list = `query{organization(ref:"${orgId}"){apps{id agents{id} memberCount}}}`;
    const first = await run(root, ctx);
    expect((first.data as any).app.agents).toHaveLength(1);
    const firstList = await run(list, ctx);
    expect((firstList.data as any).organization.apps[0].agents).toHaveLength(1);
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: readerCook.id }, data: { deletedAt: new Date() } });
    const second = await run(root, ctx); // the same Context object again
    expect((second.data as any).app.agents).toBeNull();
    expect((second.data as any).app.memberCount).toBeNull();
    const secondList = await run(list, ctx);
    // no longer an organization member: the organization is not readable, so the list is not reached through it
    expect((secondList.data as any)?.organization ?? null).toBeNull();
  });

  it('6. impersonation narrows to the session organization', async () => {
    const imp = { orgId, userId: orgAdmin.id } as never;
    const inOrg = await run(rootReads(1, 'agents{id}'), as(reader.id, { impersonation: imp, roles: [] }));
    expect((inOrg.data as any).a0.agents).toHaveLength(1);
    const otherApp = await addApp(9, otherOrgId);
    await db.orgMember.create({ data: { organizationId: otherOrgId, userId: reader.id, role: 'READER' } as never });
    const outside = await run(`query{a:app(ref:"${otherApp.id}"){id agents{id}}}`, as(reader.id, { impersonation: imp, roles: [] }));
    expect((outside.data as any)?.a ?? null).toBeNull();
  });

  it('7. a platform ADMIN reads the full roster and adds no membership read for the withhold', async () => {
    const res = await run(rootReads(3, 'agents{id} memberCount'), as(platform.id, { roles: ['ADMIN'] }));
    expect((res.data as any).a0.agents).toHaveLength(1);
    expect(membershipOps(), membershipOps().join(',')).toHaveLength(0);
  });

  it('8. an outside plain member is withheld the roster, through root and list reads', async () => {
    const root = await run(rootReads(1, 'id agents{id} memberCount'), as(cook.id));
    expect((root.data as any).a0.id).toBe(apps[0].id);
    expect((root.data as any).a0.agents).toBeNull();
    expect((root.data as any).a0.memberCount).toBeNull();
    const viaAgent = await run(`query{agent(ref:"${agentId}"){appAgents{agent{id}} apps{id}}}`, as(cook.id));
    expect((viaAgent.data as any)?.agent?.appAgents ?? []).toHaveLength(0);
    expect((viaAgent.data as any)?.agent?.apps ?? []).toHaveLength(0);
  });

  it('9. a deleted App is never admitted by a root read and fails closed on a nested path', async () => {
    await db.app.update({ where: { id: apps[0].id }, data: { deletedAt: new Date() } });
    const res = await run(rootReads(1, 'id agents{id}'), as(reader.id));
    expect((res.data as any).a0).toBeNull();
    // nested path: a Memory of the deleted App must not hand out the roster either
    const mem = await db.memory.create({ data: { id: generateId(), name: 'Gone', urn: `${orgUrn}:argone`, class: 'app', appId: apps[0].id, organizationId: orgId } as never });
    const nested = await run(`query{memory(ref:"${mem.id}"){id app{id agents{id}}}}`, as(platform.id, { roles: ["ADMIN"] }));
    expect(nested.errors, JSON.stringify(nested.errors)).toBeUndefined();
    expect((nested.data as any)?.memory?.id, 'the parent Memory resolved, so the nested read ran').toBe(mem.id);
    expect((nested.data as any).memory.app?.agents ?? null).toBeNull();
  });

  it('10. an App reached through a nested path with no record still withholds from an outside plain member', async () => {
    const worker = await db.worker.findFirst();
    expect(worker ?? null).toBeNull(); // no worker fixture here: the no-record fallback is pinned through the memory path below
    const mem = await db.memory.create({ data: { id: generateId(), name: 'Team', urn: `${orgUrn}:arteam`, class: 'app', appId: apps[0].id, organizationId: orgId } as never });
    const res = await run(`query{memory(ref:"${mem.id}"){id app{id agents{id}}}}`, as(cook.id));
    expect(res.errors, JSON.stringify(res.errors)).toBeUndefined();
    const memory = (res.data as any)?.memory;
    expect(memory?.app?.id, 'the App resolves through the Memory').toBe(apps[0].id);
    expect(memory.app.agents).toBeNull();
  });
});
