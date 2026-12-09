/**
 * #6153 (Holger, 2026-12-09, turn 151): `auth`'s doors preload an organization's members and nothing else; its
 * memories, Apps and subscriptions are loaded by the field that owns them, when a client asks.
 *
 * Holds: what the doors return (`auth/api/graphql/schema/orgInclude.ts`); that each field answers exactly what it
 * answered for a parent preloaded the old way (`core`'s `ORG_INCLUDE`), for a platform admin, a member and a
 * stranger, on a fixture where every filter of the include decides something; that the organizations of one list
 * share ONE query per field (`resolvers.types.ts`) and still each get only their own rows; and that a client which
 * asks for members alone causes no read of the modules above.
 */
import { createHash } from 'node:crypto';
import { ApolloServer } from '@apollo/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { ORG_INCLUDE } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { ORG_OWN_INCLUDE } from '../../modules/auth/api/graphql/schema/orgInclude.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
type Who = 'admin' | 'member' | 'stranger';
let users: Record<Who, string>;
let orgs: string[];
const ctx = (who: Who): Context => ({ db, userId: users[who], roles: who === 'admin' ? ['ADMIN'] : ['READER'] });
const ids = (rows: unknown) => (rows as Array<{ id: string }>).map((row) => row.id);

beforeEach(async () => {
  await cleanDb(db);
  users = {} as Record<Who, string>;
  for (const who of ['admin', 'member', 'stranger'] as const) {
    users[who] = (await db.user.create({ data: { handle: `oi6153-${who}`, roles: who === 'admin' ? ['ADMIN'] : ['READER'] } })).id;
  }
  orgs = [];
  for (const n of [0, 1, 2]) {
    const urn = `oi6153-${n}.test`;
    const org = (await db.organization.create({ data: { name: `Org ${n}`, urn } })).id;
    orgs.push(org);
    await db.orgMember.create({ data: { organizationId: org, userId: users.member, role: 'READER' } });
    // Apps: two live (named against their creation order, so the order by name shows), one soft-deleted.
    const appB = await db.app.create({ data: { organizationId: org, name: 'b-app', urn: `${urn}:b-app` } });
    const appA = await db.app.create({ data: { organizationId: org, name: 'a-app', urn: `${urn}:a-app` } });
    await db.app.create({ data: { organizationId: org, name: 'gone-app', urn: `${urn}:gone-app`, deletedAt: new Date() } });
    for (const [i, revokedAt] of [null, null, new Date()].entries()) {
      const raw = `hdr_app_${n}_${i}_oi6153`;
      await db.appKey.create({ data: { appId: appA.id, keyHash: createHash('sha256').update(raw).digest('hex'), keyPreview: raw.slice(0, 12), revokedAt } });
    }
    // Memories: two live organization memories, one soft-deleted, one that belongs to an App.
    const memory = (name: string, more: Record<string, unknown> = {}) => db.memory.create({ data: {
      organizationId: org, name, urn: `${urn}:${name}`, class: 'knowledge', visibility: 'ORGANIZATION', ...more,
    } });
    await memory('z-notes');
    await memory('a-notes');
    const gone = await memory('gone', { deletedAt: new Date() });
    await memory('of-an-app', { appId: appB.id });
    // Subscriptions of this organization: to a live memory of the next one, and to a soft-deleted memory.
    if (n > 0) {
      const lent = await db.memory.findFirstOrThrow({ where: { organizationId: orgs[n - 1], name: 'a-notes' } });
      await db.memorySubscription.create({ data: { memoryId: lent.id, organizationId: org } });
    }
    await db.memorySubscription.create({ data: { memoryId: gone.id, organizationId: org } });
  }
});

afterEach(() => { vi.restoreAllMocks(); });

const ABOVE = ['memories', 'apps', 'agents', 'subscriptions'] as const;

describe('what the doors of auth preload', () => {
  it('the include names the members and nothing else', () => {
    expect(Object.keys(ORG_OWN_INCLUDE)).toEqual(['members']);
    expect(ORG_INCLUDE.members).toBe(ORG_OWN_INCLUDE.members);
  });

  it('organization(ref) and organizations return the members and none of the modules above', async () => {
    const one = await resolvers.Query.organization({}, { ref: orgs[0] }, ctx('member'));
    const page = (await resolvers.Query.organizations({}, {}, ctx('member'))).items;
    for (const org of [one!, ...page]) {
      expect((org as { members: unknown[] }).members).toHaveLength(1);
      for (const field of ABOVE) expect(org).not.toHaveProperty(field);
    }
    expect(page).toHaveLength(3);
  });

  it('a door that changes an organization returns the same shape', async () => {
    const updated = await resolvers.Mutation.updateOrganization({}, { ref: orgs[0], name: 'Renamed' } as never, ctx('admin'));
    expect((updated as { name: string }).name).toBe('Renamed');
    for (const field of ABOVE) expect(updated).not.toHaveProperty(field);
  });
});

describe('each field answers what it answered for a preloaded parent', () => {
  it.each(['admin', 'member', 'stranger'] as const)('for the %s', async (who) => {
    for (const org of orgs) {
      const preloaded = await db.organization.findUniqueOrThrow({ where: { id: org }, include: ORG_INCLUDE });
      const bare = await db.organization.findUniqueOrThrow({ where: { id: org }, include: ORG_OWN_INCLUDE });
      for (const field of ['memories', 'apps', 'subscriptions'] as const) {
        const resolve = resolvers.Organization[field] as (parent: unknown, args: unknown, c: Context) => Promise<unknown>;
        expect(ids(await resolve(bare, {}, ctx(who))), `${field} of ${org}`).toEqual(ids(await resolve(preloaded, {}, ctx(who))));
      }
      // The rows themselves: the same live keys on each App (the lazy load states their order, the preload did not).
      const keysOf = (apps: unknown) => (apps as Array<{ id: string; keys: Array<{ id: string }> }>).map((app) => [app.id, ids(app.keys).sort()]);
      expect(keysOf(await resolvers.Organization.apps(bare, {}, ctx('admin')))).toEqual(keysOf(await resolvers.Organization.apps(preloaded, {}, ctx('admin'))));
    }
  });

  it('on this fixture every filter decides something', async () => {
    const bare = { id: orgs[1] };
    const memories = await resolvers.Organization.memories(bare, {}, ctx('admin')) as Array<{ name: string }>;
    expect(memories.map((m) => m.name)).toEqual(['a-notes', 'z-notes']); // by name; not the deleted one, not the App's
    const apps = await resolvers.Organization.apps(bare, {}, ctx('admin')) as unknown as Array<{ name: string; keys: unknown[] }>;
    expect(apps.map((a) => [a.name, a.keys.length])).toEqual([['a-app', 2], ['b-app', 0]]); // by name; not the deleted App, not the revoked key
    expect(await resolvers.Organization.subscriptions(bare, {}, ctx('admin'))).toHaveLength(1); // not the one to a deleted memory
    expect(await resolvers.Organization.memories(bare, {}, ctx('stranger'))).toEqual([]);
  });
});

describe('the organizations of one list share one query per field', () => {
  it('and each still gets only its own rows, in its own order', async () => {
    const memory = vi.spyOn(db.memory, 'findMany');
    const app = vi.spyOn(db.app, 'findMany');
    const subscription = vi.spyOn(db.memorySubscription, 'findMany');
    const listed = orgs.map((id) => ({ id }));
    const [memories, apps, subscriptions] = await Promise.all([
      Promise.all(listed.map((org) => resolvers.Organization.memories(org, {}, ctx('admin')))),
      Promise.all(listed.map((org) => resolvers.Organization.apps(org, {}, ctx('admin')))),
      Promise.all(listed.map((org) => resolvers.Organization.subscriptions(org, {}, ctx('admin')))),
    ]);
    // One context per call above, so nothing was shared: a batch is per request.
    expect(memory.mock.calls.filter(([args]) => 'organizationId' in (args?.where ?? {}))).toHaveLength(3);

    memory.mockClear(); app.mockClear(); subscription.mockClear();
    const request = ctx('admin');
    const [memories1, apps1, subscriptions1] = await Promise.all([
      Promise.all(listed.map((org) => resolvers.Organization.memories(org, {}, request))),
      Promise.all(listed.map((org) => resolvers.Organization.apps(org, {}, request))),
      Promise.all(listed.map((org) => resolvers.Organization.subscriptions(org, {}, request))),
    ]);
    expect(memory.mock.calls.filter(([args]) => 'organizationId' in (args?.where ?? {}))).toHaveLength(1);
    expect(app.mock.calls.filter(([args]) => 'organizationId' in (args?.where ?? {}))).toHaveLength(1);
    expect(subscription.mock.calls).toHaveLength(1);
    // Batched or not, the same rows for each organization, and never another organization's.
    expect(memories1.map(ids)).toEqual(memories.map(ids));
    expect(apps1.map(ids)).toEqual(apps.map(ids));
    expect(subscriptions1.map(ids)).toEqual(subscriptions.map(ids));
    for (const [i, org] of orgs.entries()) {
      expect((memories1[i] as Array<{ organizationId: string }>).every((row) => row.organizationId === org)).toBe(true);
      expect((memories1[i] as unknown[]).length).toBe(2);
      expect((apps1[i] as Array<{ organizationId: string }>).every((row) => row.organizationId === org)).toBe(true);
      expect((subscriptions1[i] as Array<{ organizationId: string }>).every((row) => row.organizationId === org)).toBe(true);
    }
    expect(subscriptions1.map((rows) => (rows as unknown[]).length)).toEqual([0, 1, 1]);
  });

  it('an organization nobody listed has no rows, not another one\'s', async () => {
    const request = ctx('admin');
    const [none, some] = await Promise.all([
      resolvers.Organization.memories({ id: 'no-such-organization' }, {}, request),
      resolvers.Organization.memories({ id: orgs[0] }, {}, request),
    ]);
    expect(none).toEqual([]);
    expect(some).toHaveLength(2);
  });
});

describe('through the schema, as a client asks', () => {
  const run = async (who: Who, source: string, variables: Record<string, unknown> = {}) => {
    const result = await server.executeOperation({ query: source, variables }, { contextValue: ctx(who) });
    if (result.body.kind !== 'single') throw new Error('unexpected incremental result');
    expect(result.body.singleResult.errors).toBeUndefined();
    return result.body.singleResult.data as Record<string, never>;
  };

  it('a list that asks for members alone reads no memory, App, agent or subscription', async () => {
    const spies = [vi.spyOn(db.memory, 'findMany'), vi.spyOn(db.app, 'findMany'), vi.spyOn(db.agent, 'findMany'), vi.spyOn(db.memorySubscription, 'findMany')];
    const data = await run('member', '{ organizations { items { id name members { id role user { id } } } total } }');
    expect((data.organizations as { items: unknown[] }).items).toHaveLength(3);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('a list that asks for everything gets each organization\'s own, from one query per field', async () => {
    const memory = vi.spyOn(db.memory, 'findMany');
    const app = vi.spyOn(db.app, 'findMany');
    const data = await run('admin', '{ organizations { items { id memories { id name organizationId } apps { id name } subscriptions { id } } } }');
    const items = (data.organizations as { items: Array<{ id: string; memories: Array<{ name: string; organizationId: string }>; apps: Array<{ name: string }>; subscriptions: unknown[] }> }).items;
    expect(items.map((o) => o.id)).toEqual(orgs);
    for (const o of items) {
      expect(o.memories.map((m) => m.name)).toEqual(['a-notes', 'z-notes']);
      expect(o.memories.every((m) => m.organizationId === o.id)).toBe(true);
      expect(o.apps.map((a) => a.name)).toEqual(['a-app', 'b-app']);
    }
    expect(items.map((o) => o.subscriptions.length)).toEqual([0, 1, 1]);
    expect(memory.mock.calls.filter(([args]) => 'organizationId' in (args?.where ?? {}))).toHaveLength(1);
    expect(app.mock.calls.filter(([args]) => 'organizationId' in (args?.where ?? {}))).toHaveLength(1);
  });
});
