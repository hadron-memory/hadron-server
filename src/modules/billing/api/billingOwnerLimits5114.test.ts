/**
 * hadron-server#5114 (Billing A7e): the BILLING platform role on `ownerLimits`, `setOwnerLimits` and `clearOwnerLimits`.
 *
 * hrn:node:hadronmemory.com:specs:cor:acl:150:06 (Proposed; citation confirmed by Holger on #5009): an owner's limits are
 * read "by a platform admin or the billing role ... for any owner", and "set and cleared only by a platform admin or the
 * billing role"; "an impersonated session and an App key never read a person's limits or write any". The role's own
 * line, hrn:node:hadronmemory.com:specs:cor:api:010:01, names "the owner-limit writes". The read rests on 150:06 alone
 * (Proposed), which the coordinator accepted building before Holger confirms (gate, #5114).
 *
 * A BILLING-only user is refused before any resolver runs everywhere outside `BILLING_ONLY_FIELDS` (#5097), so the
 * allowances are pinned through the real HTTP server (plugin and resolver), and the session-kind refusals at the
 * resolver with a crafted context (a stored BILLING user cannot be impersonated or carry an App key over HTTP here).
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { BILLING_ONLY_FIELDS } from '../../auth/lib/auth/billingRole.js';
import { reloadOwnerDefaultLimitsForTests } from '../../auth/lib/ownerLimits/defaults.js';
import { OWNER_LIMIT_KEY_LIST } from '../../auth/lib/ownerLimits/keys.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { formatGraphQLError } from '../../../composition/api/graphql/formatError.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const READ = `query($orgRef: String, $userRef: ID) { ownerLimits(orgRef: $orgRef, userRef: $userRef) { key limit used } }`;
const SET = `mutation($input: SetOwnerLimitsInput!) { setOwnerLimits(input: $input) { key limit used } }`;
const CLEAR = `mutation($input: ClearOwnerLimitsInput!) { clearOwnerLimits(input: $input) { key limit used } }`;
const src = { sourceType: 'stripe-subscription', sourceId: 'sub_1', note: 'plan change' };
const FORBIDDEN = { message: 'Forbidden', code: 'FORBIDDEN' };

let server: Server;
let base: string;
let billingUser: string;
let billingKey: string;
let readerKey: string;
let person: string;
let orgId: string;

async function http(query: string, bearer: string, variables?: Record<string, unknown>) {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ query, variables }),
  });
  return await response.json() as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> };
}
const firstError = (r: { errors?: Array<{ message: string; extensions?: { code?: string } }> }) =>
  r.errors?.[0] && { message: r.errors[0].message, code: r.errors[0].extensions?.code };
const nodesRow = (rows: Array<{ key: string; limit: string | null }>) => rows.find((x) => x.key === 'nodes');

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  reloadOwnerDefaultLimitsForTests({});
  const mk = (handle: string, roles: ('READER' | 'BILLING')[]) => db.user.create({ data: { id: generateId(), handle, roles } });
  billingUser = (await mk('b5114-svc', ['BILLING'])).id;
  const reader = (await mk('b5114-reader', ['READER'])).id;
  person = (await mk('b5114-person', ['READER'])).id;
  const key = async (userId: string) => (await mintUserApiKey(db, { userId, label: 'k', createdBy: userId, issuedVia: 'admin' })).rawKey;
  billingKey = await key(billingUser);
  readerKey = await key(reader);
  // The BILLING user is a member of nothing: every allowance below is "for any owner", never through a membership.
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'b5114-org', urn: `b5114-${generateId().slice(-6)}` } })).id;
});

describe('#5114 a BILLING-only key reads, sets and clears any owner\'s limits (through the #5097 plugin)', () => {
  it('reads an organization\'s limits and a person\'s, one row per key', async () => {
    for (const vars of [{ orgRef: orgId }, { userRef: person }]) {
      const r = await http(READ, billingKey, vars);
      expect(r.errors, JSON.stringify(vars)).toBeUndefined();
      expect(r.data.ownerLimits.map((x: { key: string }) => x.key)).toEqual([...OWNER_LIMIT_KEY_LIST]);
    }
  });

  it('sets limits for an organization and for a person, and the rows are written', async () => {
    const o = await http(SET, billingKey, { input: { ...src, orgRef: orgId, limits: [{ key: 'nodes', limit: '500' }] } });
    expect(o.errors).toBeUndefined();
    expect(nodesRow(o.data.setOwnerLimits)?.limit).toBe('500');
    const u = await http(SET, billingKey, { input: { ...src, userRef: person, limits: [{ key: 'nodes', limit: '20' }] } });
    expect(u.errors).toBeUndefined();
    expect(await db.ownerLimit.count({ where: { organizationId: orgId, key: 'nodes' } })).toBe(1);
    expect((await db.ownerLimit.findFirstOrThrow({ where: { ownerUserId: person, key: 'nodes' } })).updatedBy).toBe(billingUser);
  });

  it('clears limits, and the rows are gone', async () => {
    await http(SET, billingKey, { input: { ...src, orgRef: orgId, limits: [{ key: 'nodes', limit: '500' }, { key: 'apps', limit: '3' }] } });
    const r = await http(CLEAR, billingKey, { input: { ...src, orgRef: orgId, keys: ['nodes'] } });
    expect(r.errors).toBeUndefined();
    expect((await db.ownerLimit.findMany({ where: { organizationId: orgId } })).map((x) => x.key)).toEqual(['apps']);
    const all = await http(CLEAR, billingKey, { input: { ...src, orgRef: orgId } });
    expect(all.errors).toBeUndefined();
    expect(await db.ownerLimit.count({ where: { organizationId: orgId } })).toBe(0);
  });

  it('a bad input answers exactly as it does a platform admin (BAD_USER_INPUT, nothing written)', async () => {
    const r = await http(SET, billingKey, { input: { ...src, orgRef: orgId, userRef: person, limits: [{ key: 'nodes', limit: '1' }] } });
    expect(firstError(r)).toEqual({ message: 'Give exactly one of orgRef and userRef.', code: 'BAD_USER_INPUT' });
    expect(await db.ownerLimit.count()).toBe(0);
  });
});

describe('#5114 nothing more: a fourth call and a mixed operation stay refused', () => {
  it('a fourth call (a read and a write outside the allowlist) is refused FORBIDDEN', async () => {
    expect(firstError(await http(`query { me { id } }`, billingKey))).toEqual(FORBIDDEN);
    expect(firstError(await http(`query($o: String!) { creditBalance(orgRef: $o) { balanceMicroCents } }`, billingKey, { o: orgId }))).toEqual(FORBIDDEN);
    expect(firstError(await http(`mutation { createUserApiKey(label: "successor") { rawKey } }`, billingKey))).toEqual(FORBIDDEN);
  });

  it('an operation that mixes setOwnerLimits with another field is refused whole and writes nothing', async () => {
    const r = await http(`mutation($input: SetOwnerLimitsInput!) { setOwnerLimits(input: $input) { key } createOrganization(name: "mix", urn: "b5114-mix") { id } }`,
      billingKey, { input: { ...src, orgRef: orgId, limits: [{ key: 'nodes', limit: '1' }] } });
    expect(firstError(r)).toEqual(FORBIDDEN);
    expect(await db.ownerLimit.count()).toBe(0);
    expect(await db.organization.count({ where: { urn: 'b5114-mix' } })).toBe(0);
  });

  it('the allowlist is exactly the two ledger writes, the three owner-limit calls and __typename', () => {
    expect([...BILLING_ONLY_FIELDS].sort()).toEqual(
      ['__typename', 'adjustCredits', 'clearOwnerLimits', 'grantCredits', 'ownerLimits', 'setOwnerLimits'].sort());
  });

  it('control: a READER who is not a member is still refused all three, with the same answer as on main', async () => {
    expect(firstError(await http(READ, readerKey, { orgRef: orgId }))).toEqual(FORBIDDEN);
    expect(firstError(await http(READ, readerKey, { userRef: person }))).toEqual(FORBIDDEN);
    expect(firstError(await http(SET, readerKey, { input: { ...src, orgRef: orgId, limits: [{ key: 'nodes', limit: '1' }] } }))).toEqual(FORBIDDEN);
    expect(firstError(await http(CLEAR, readerKey, { input: { ...src, orgRef: orgId } }))).toEqual(FORBIDDEN);
    expect(await db.ownerLimit.count()).toBe(0);
  });
});

/**
 * The role's reach is the user's own session: an impersonated session, an App key (with or without a user) and a run
 * acting for the user never carry it (150:06 What Stays Fixed). Judged at the resolver, where the predicate lives.
 */
describe('#5114 BILLING outside its own session reads and writes nothing', () => {
  const apollo = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
  async function gql(query: string, ctx: Partial<Context>, variables?: Record<string, unknown>) {
    const res = await apollo.executeOperation({ query, variables }, { contextValue: { db, ...ctx } as Context });
    if (res.body.kind !== 'single') throw new Error('unexpected');
    return res.body.singleResult as { data?: any; errors?: ReadonlyArray<{ message: string; extensions?: Record<string, unknown> }> };
  }
  const billing = (extra: Record<string, unknown>) => ({ userId: billingUser, roles: ['BILLING'], ...extra }) as unknown as Partial<Context>;
  const cases: Array<[string, Record<string, unknown>]> = [
    ['an impersonated session', { impersonation: { orgId: generateId() } }],
    ['an App key that carries the user', { appId: 'a', appKeyId: 'k' }],
    ['a run acting for the user', { appId: 'a', clientId: 'run:x' }],
    ['a run principal with no App id', { clientId: 'run:x' }],
  ];

  it('control: the same context in its own session is admitted at the resolver', async () => {
    expect((await gql(READ, billing({}), { userRef: person })).errors).toBeUndefined();
    expect((await gql(READ, billing({}), { orgRef: orgId })).errors).toBeUndefined();
    expect((await gql(SET, billing({}), { input: { ...src, userRef: person, limits: [{ key: 'nodes', limit: '7' }] } })).errors).toBeUndefined();
  });

  it('a BILLING user demoted since sign-in sets and clears nothing (the transaction re-reads the role)', async () => {
    await db.user.update({ where: { id: billingUser }, data: { roles: ['READER'] } });
    for (const [q, v] of [
      [SET, { input: { ...src, userRef: person, limits: [{ key: 'nodes', limit: '7' }] } }],
      [CLEAR, { input: { ...src, orgRef: orgId } }],
    ] as const) {
      const r = await gql(q, billing({}), v as Record<string, unknown>);
      expect(r.errors?.[0]?.extensions?.code, q.slice(0, 30)).toBe('FORBIDDEN');
    }
    expect(await db.ownerLimit.count()).toBe(0);
  });

  it('a BILLING key revoked since sign-in sets and clears nothing (the transaction re-validates the key)', async () => {
    const keyRow = await db.userApiKey.findFirstOrThrow({ where: { userId: billingUser } });
    const ctx = billing({ apiKeyId: keyRow.id });
    expect((await gql(SET, ctx, { input: { ...src, userRef: person, limits: [{ key: 'nodes', limit: '7' }] } })).errors).toBeUndefined();
    await db.ownerLimit.deleteMany({});
    await db.userApiKey.update({ where: { id: keyRow.id }, data: { revokedAt: new Date() } });
    for (const [q, v] of [
      [SET, { input: { ...src, userRef: person, limits: [{ key: 'nodes', limit: '7' }] } }],
      [CLEAR, { input: { ...src, orgRef: orgId } }],
    ] as const) {
      const r = await gql(q, ctx, v as Record<string, unknown>);
      expect(r.errors?.[0]?.extensions?.code, q.slice(0, 30)).toBe('FORBIDDEN');
    }
    expect(await db.ownerLimit.count()).toBe(0);
  });

  it('an unknown orgRef answers BILLING exactly as it answers a platform admin', async () => {
    const admin = { userId: generateId(), roles: ['ADMIN'] } as unknown as Partial<Context>;
    for (const orgRef of ['b5114-no-such-org', generateId()]) {
      const asBilling = await gql(READ, billing({}), { orgRef });
      const asAdmin = await gql(READ, admin, { orgRef });
      expect(asAdmin.errors?.[0]?.extensions?.code).not.toBe('FORBIDDEN');
      expect(asBilling.errors?.[0]?.message).toBe(asAdmin.errors?.[0]?.message);
      expect(asBilling.errors?.[0]?.extensions?.code).toBe(asAdmin.errors?.[0]?.extensions?.code);
    }
  });

  for (const [label, extra] of cases) {
    it(`${label}: read (person and organization), set and clear are each refused FORBIDDEN and nothing is written`, async () => {
      for (const [q, v] of [
        [READ, { userRef: person }],
        [READ, { orgRef: orgId }],
        [SET, { input: { ...src, userRef: person, limits: [{ key: 'nodes', limit: '7' }] } }],
        [CLEAR, { input: { ...src, orgRef: orgId } }],
      ] as const) {
        const r = await gql(q, billing(extra), v as Record<string, unknown>);
        expect(r.errors?.[0]?.message, `${label} ${q.slice(0, 30)}`).toBe('Forbidden');
        expect(r.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
      }
      expect(await db.ownerLimit.count()).toBe(0);
    });
  }
});

describe('#5114 the schema descriptions state who may call the three owner-limit fields', () => {
  it('ownerLimits, setOwnerLimits and clearOwnerLimits name the BILLING role and its own-session restriction', async () => {
    const { buildSchema } = await import('graphql');
    const schema = buildSchema(typeDefs);
    const fields = [
      schema.getQueryType()!.getFields().ownerLimits,
      schema.getMutationType()!.getFields().setOwnerLimits,
      schema.getMutationType()!.getFields().clearOwnerLimits,
    ];
    for (const field of fields) {
      expect(field.description, field.name).toContain('BILLING platform role in its own session');
      expect(field.description, field.name).toContain('never an impersonated session, an App key or a run acting for its user');
      expect(field.description, field.name).not.toContain('PLATFORM ADMIN ONLY');
    }
  });
});
