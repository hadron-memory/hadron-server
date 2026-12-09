/**
 * hadron-server#6153, slice Y: auth's own endpoint, /auth/v1/graphql, on the real server (decisions D15 and D15a of
 * the backend-module-surface discussion: an endpoint per module, versioned, beside /graphql, which keeps serving
 * everything; the server publishes the list of module endpoints).
 *
 * The endpoint serves auth's part of the schema through the same mount as /graphql. So for an operation both can
 * answer, the two answers are the same bytes; what the refusals before any resolver say is the same bytes; and a
 * field that points to a module above auth is unknown at auth's endpoint.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer as httpServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildSchema, isObjectType } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { createSignIn } from '../../modules/auth/auth/signIn.js';
import { MODULE_ENDPOINTS_PATH, moduleEndpointList, mountModuleEndpointsRoute } from '../api/moduleEndpoints.js';
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { modules } from '../modules.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const WHOLE = '/graphql';
const OWN = '/auth/v1/graphql';

let http: Server;
let base: string;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });

interface Answer { status: number; text: string; json: any }

async function ask(path: string, query: string, authorization?: string, extensions?: Record<string, unknown>): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify({ query, ...(extensions ? { extensions } : {}) }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* a body that is not JSON fails the assertions with its text */ }
  return { status: res.status, text, json };
}

/** The same request at both endpoints. */
async function both(query: string, authorization?: string): Promise<{ whole: Answer; own: Answer }> {
  return { whole: await ask(WHOLE, query, authorization), own: await ask(OWN, query, authorization) };
}

let tokens: { member: string; admin: string; billing: string; impersonation: string };
let orgId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Endpoint 6153', urn: 'endpoint6153.example' } });
  orgId = org.id;
  const member = await db.user.create({ data: { handle: 'ep6153-member', name: 'Mem Ber', email: 'member@endpoint6153.example', roles: ['READER'] } });
  const other = await db.user.create({ data: { handle: 'ep6153-other', name: 'Oth Er', email: 'other@endpoint6153.example', roles: ['READER'] } });
  const admin = await db.user.create({ data: { handle: 'ep6153-admin', roles: ['ADMIN'] } });
  const billing = await db.user.create({ data: { handle: 'ep6153-billing', roles: ['BILLING'] } });
  await db.orgMember.createMany({
    data: [
      { organizationId: org.id, userId: member.id, role: 'READER' },
      { organizationId: org.id, userId: other.id, role: 'OWNER' },
      { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    ],
  });
  const tokenOf = async (userId: string): Promise<string> => {
    const signIn = await db.$transaction((tx) => createSignIn(tx, { userId, method: 'email', passkeyId: null }));
    return `Bearer ${await signJwt({ sub: userId, roles: [], sid: signIn.id })}`;
  };
  const imp = await db.impersonationSession.create({
    data: { adminUserId: admin.id, targetUserId: member.id, organizationId: org.id, expiresAt: new Date(Date.now() + 60_000) },
  });
  tokens = {
    member: await tokenOf(member.id),
    admin: await tokenOf(admin.id),
    billing: await tokenOf(billing.id),
    impersonation: `Bearer ${await signJwt({ sub: member.id, roles: [], imp: { sid: imp.id, act: admin.id, org: org.id } })}`,
  };
});

/** auth's own reads, with the gated fields (a member's role, a person's name and address). */
const OWN_READS = `{
  authenticationStatus
  me { id handle name email roles urn sharedOrganizations { total } }
  authContext { principalType user { id handle } }
  organizations { total items { id name urn hasGithubAppPrivateKey createdAt members { id role canInvite user { id handle name email } } } }
}`;

describe('an operation both endpoints can answer', () => {
  it.each(['member', 'admin', 'impersonation'] as const)('reads the same bytes for the %s credential', async (who) => {
    const { whole, own } = await both(OWN_READS, tokens[who]);
    expect(whole.status).toBe(200);
    expect(whole.json.errors).toBeUndefined();
    expect(whole.json.data.organizations.total).toBe(1);
    expect(whole.json.data.organizations.items[0].members).toHaveLength(3);
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
  });

  it('a READER member is shown no co-member role at either endpoint (the field gate travels with the field)', async () => {
    const { whole, own } = await both(OWN_READS, tokens.member);
    const roles = (answer: Answer): Array<string | null> =>
      answer.json.data.organizations.items[0].members.map((m: { role: string | null }) => m.role).sort();
    expect(roles(whole)).toEqual(['READER', null, null].sort());
    expect(roles(own)).toEqual(roles(whole));
  });

  it('reads the same bytes with no credential', async () => {
    const { whole, own } = await both('{ authenticationStatus me { id } authContext { principalType } }');
    expect(whole.status).toBe(200);
    expect(whole.json.data.authenticationStatus).toBe('ANONYMOUS');
    expect(own.text).toBe(whole.text);
  });

  it("a write at auth's endpoint is the write /graphql reads back", async () => {
    const made = await ask(OWN, 'mutation { createOrganization(name: "Made At Own", urn: "made-at-own.example") { id name urn } }', tokens.admin);
    expect(made.json.errors).toBeUndefined();
    const id = made.json.data.createOrganization.id as string;
    const read = await both(`{ organization(ref: "${id}") { id name urn } }`, tokens.admin);
    expect(read.whole.json.data.organization).toEqual({ id, name: 'Made At Own', urn: 'hrn:org:made-at-own.example' });
    expect(read.own.text).toBe(read.whole.text);
  });
});

describe("what is not auth's is unknown at auth's endpoint", () => {
  it.each([
    ['a field of Organization that points to core', '{ organizations { items { id memories { id } } } }', 'Cannot query field "memories" on type "Organization"'],
    ['a field of Organization that points to platform', '{ organizations { items { id apps { id } } } }', 'Cannot query field "apps" on type "Organization"'],
    ['a field of User that points to platform', '{ me { id appMemberships { role } } }', 'Cannot query field "appMemberships" on type "User"'],
    ["a query of another module's", '{ memories { total } }', 'Cannot query field "memories" on type "Query"'],
  ])('%s', async (_what, query, message) => {
    const { whole, own } = await both(query, tokens.member);
    expect(whole.status).toBe(200);
    expect(whole.json.errors).toBeUndefined();
    expect(own.status).toBe(400);
    expect(own.json.data).toBeUndefined();
    expect(own.json.errors[0].extensions.code).toBe('GRAPHQL_VALIDATION_FAILED');
    expect(own.json.errors[0].message).toContain(message);
  });

  it("a mutation of another module's", async () => {
    const own = await ask(OWN, 'mutation { createMemory(name: "x") { id } }', tokens.admin);
    expect(own.status).toBe(400);
    expect(own.json.errors[0].message).toContain('Cannot query field "createMemory" on type "Mutation"');
    expect(await db.memory.count()).toBe(0);
  });
});

describe('the refusals before any resolver are the same at both endpoints', () => {
  const same = async (query: string, authorization: string | undefined, code: string): Promise<Answer> => {
    const { whole, own } = await both(query, authorization);
    expect(whole.json?.errors?.[0]?.extensions?.code, whole.text).toBe(code);
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
    return own;
  };

  it('a write under impersonation (the read-only plugin)', async () => {
    await same('mutation { updateMyProfile(name: "Changed") { id } }', tokens.impersonation, 'IMPERSONATION_READ_ONLY');
    expect((await db.user.findFirstOrThrow({ where: { handle: 'ep6153-member' } })).name).toBe('Mem Ber');
  });

  it('an organization reference from a signed-out caller (the signed-out doors plugin)', async () => {
    const { whole, own } = await both(`mutation { deleteOrganization(ref: "${orgId}") }`);
    expect(whole.json.errors[0].extensions.code).toBeDefined();
    expect(whole.json.data ?? null).toBeNull();
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).deletedAt).toBeNull();
  });

  it('a billing-only principal (the billing-only plugin)', async () => {
    await same('{ me { id } organizations { total } }', tokens.billing, 'FORBIDDEN');
  });

  it('a document over the cost bound (complexity admission)', async () => {
    await same(
      '{ organizations(limit: 200) { items { members { user { sharedOrganizations(limit: 200) { items { id name urn } } } } } } }',
      tokens.member,
      'QUERY_TOO_COMPLEX',
    );
  });

  it('a query source over the byte bound', async () => {
    const query = `{ authenticationStatus ${'#'.repeat(40_000)}\n}`;
    const { whole, own } = await both(query, tokens.member);
    expect(whole.status).toBeGreaterThanOrEqual(400);
    expect(own.status).toBe(whole.status);
    expect(own.text).toBe(whole.text);
  });

  it('a credential that does not authenticate reads REFUSED, not an error', async () => {
    const { whole, own } = await both('{ authenticationStatus }', 'Bearer not.a.token');
    expect(whole.json.data.authenticationStatus).toBe('REFUSED');
    expect(own.text).toBe(whole.text);
  });
});

describe('the request body limit', () => {
  it("auth's endpoint takes a body over the default 100 kB limit, as /graphql does", async () => {
    // The padding rides in the request's `extensions`, which the server reads past: only the body's size counts here.
    const padding = 'x'.repeat(300_000);
    for (const path of [WHOLE, OWN]) {
      const answer = await ask(path, '{ authenticationStatus }', tokens.member, { pad: padding });
      expect(answer.status, path).toBe(200);
      expect(answer.json.data.authenticationStatus, path).toBe('AUTHENTICATED');
    }
  });
});

describe('the schema read', () => {
  const read = async (path: string, authorization?: string): Promise<{ status: number; text: string }> => {
    const res = await fetch(`${base}${path}/schema`, { headers: authorization ? { authorization } : {} });
    return { status: res.status, text: await res.text() };
  };

  it('needs a credential, with the same refusal as /graphql/schema', async () => {
    const whole = await read(WHOLE);
    const own = await read(OWN);
    expect(whole.status).toBe(401);
    expect(own).toEqual(whole);
  });

  it('refuses a billing-only principal, as /graphql/schema does', async () => {
    const whole = await read(WHOLE, tokens.billing);
    expect(whole.status).toBe(403);
    expect(await read(OWN, tokens.billing)).toEqual(whole);
  });

  it("answers auth's part: its queries and types, nothing of a module above", async () => {
    const own = await read(OWN, tokens.member);
    expect(own.status).toBe(200);
    const schema = buildSchema(own.text);
    const organization = schema.getType('Organization');
    if (!isObjectType(organization)) throw new Error('Organization is not an object type');
    expect(Object.keys(schema.getQueryType()!.getFields())).toContain('organizations');
    expect(Object.keys(organization.getFields())).toContain('members');
    expect(Object.keys(organization.getFields())).not.toContain('memories');
    expect(schema.getType('Memory')).toBeUndefined();
    expect(schema.getType('App')).toBeUndefined();
    const whole = buildSchema((await read(WHOLE, tokens.member)).text);
    expect(whole.getType('Memory')).toBeDefined();
    expect(Object.keys(schema.getTypeMap()).length).toBeLessThan(Object.keys(whole.getTypeMap()).length);
  });
});

describe('paths beside it', () => {
  it.each(['/auth/v2/graphql', '/auth/graphql', '/core/v1/graphql'])('%s is not served', async (path) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '{ __typename }' }),
    });
    expect(res.status).toBe(404);
  });
});

describe(`GET ${MODULE_ENDPOINTS_PATH}: the list of module endpoints`, () => {
  const EXPECTED = '{"modules":{"auth":{"version":"v1","url":"/auth/v1/graphql"}}}';

  it('answers the list, with no credential, no database write and nothing per caller', async () => {
    const events = await db.usageEvent.count();
    const res = await fetch(`${base}${MODULE_ENDPOINTS_PATH}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.text()).toBe(EXPECTED);
    expect(await db.usageEvent.count()).toBe(events);
    expect(JSON.stringify(moduleEndpointList(modules))).toBe(EXPECTED);
  });

  it('is the same for a signed-in caller, and a matching ETag answers 304', async () => {
    const first = await fetch(`${base}${MODULE_ENDPOINTS_PATH}`, { headers: { authorization: tokens.member } });
    expect(await first.text()).toBe(EXPECTED);
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    // node:http, not fetch: fetch adds `Cache-Control: no-cache` to a conditional request, which asks for a full answer.
    const again = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(`${base}${MODULE_ENDPOINTS_PATH}`, { headers: { 'if-none-match': etag } }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(again).toEqual({ status: 304, body: '' });
  });

  it('every address in it, resolved against the address the list was read from, is a GraphQL endpoint', async () => {
    const listAt = `${base}${MODULE_ENDPOINTS_PATH}`;
    const list = await (await fetch(listAt)).json() as { modules: Record<string, { version: string; url: string }> };
    expect(Object.keys(list.modules)).toEqual(['auth']);
    for (const entry of Object.values(list.modules)) {
      const address = new URL(entry.url, listAt);
      expect(address.origin).toBe(new URL(base).origin);
      const res = await fetch(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '{ __typename }' }) });
      expect(await res.text()).toBe('{"data":{"__typename":"Query"}}\n');
    }
  });

  it('answers GET only', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await fetch(`${base}${MODULE_ENDPOINTS_PATH}`, { method })).status, method).toBe(404);
    }
  });

  it('leaves out a module that states no part of the API, and refuses two modules of one name', () => {
    const quiet = defineModule({ name: 'quiet' });
    const loud = defineModule({ name: 'loud', graphql: { version: 'v2', typeDefs: '', resolvers: {} } });
    expect(moduleEndpointList([quiet, loud])).toEqual({ modules: { loud: { version: 'v2', url: '/loud/v2/graphql' } } });
    expect(() => moduleEndpointList([loud, loud])).toThrow(/Two modules are named "loud"/);
  });

  it('over the limit answers a bodiless 429, the same for every caller', async () => {
    const app = express();
    mountModuleEndpointsRoute(app, modules, { limitPerMinute: 2 });
    const limited = httpServer(app);
    await new Promise<void>((r) => limited.listen(0, '127.0.0.1', r));
    try {
      const at = `http://127.0.0.1:${(limited.address() as AddressInfo).port}${MODULE_ENDPOINTS_PATH}`;
      expect((await fetch(at)).status).toBe(200);
      expect((await fetch(at)).status).toBe(200);
      const refused = await fetch(at);
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('60');
      expect(refused.headers.get('access-control-allow-origin')).toBe('*');
      expect(await refused.text()).toBe('');
    } finally {
      await closeServerIfStarted(limited);
    }
  });
});
