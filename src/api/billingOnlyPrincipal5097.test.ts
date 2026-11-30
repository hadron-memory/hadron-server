/**
 * hadron-server#5097 (Billing A5 follow-up; hrn:node:hadronmemory.com:specs:cor:api:010:01, Decided by Holger
 * 2026-11-24, "Refuse (Recommended)"): a principal whose ONLY platform role is BILLING does the ledger writes and
 * nothing else. It is refused on every authenticated surface that checks no role, with the gate's ordinary answer:
 *
 *  - GraphQL: every operation except `grantCredits` and `adjustCredits` (and `__typename`), queries included, and
 *    an operation that mixes an allowed field with any other is refused whole. Named in the issue: `createUserApiKey`
 *    (a leaked key could mint its own successor), `createOrganization`, `acceptInvitation`.
 *  - `/graphql/schema`, `POST /sessions/:id/outcome`, `GET /auth/me` (a JWT, judged on the stored row).
 *  - OAuth consent (`/oauth/authorize` GET and POST, signed in by the `hadron_token` cookie): `access_denied`, no code.
 *  - `/mcp`: a new connection (sessionful and sessionless) and every request on a connection already open when the
 *    user became BILLING-only.
 *
 * Controls: the two ledger writes still succeed for the same key; a READER and a platform ADMIN keep every surface.
 * Every pin runs through the real HTTP server, so the guard is exercised where the principal is resolved.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb } from '../test/helpers.js';
import { generateId } from '../lib/id.js';
import { mintUserApiKey } from '../middleware/auth.js';
import { signJwt } from '../auth/jwt.js';
import { isBillingOnlyPrincipal } from '../lib/auth/billingRole.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../test/startServerFixture.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;
let billingUser: string;
let billingKey: string;
let readerUser: string;
let readerKey: string;
let adminKey: string;
let adminUser: string;
let orgId: string;

const FORBIDDEN = { message: 'Forbidden', code: 'FORBIDDEN' };

async function gql(query: string, bearer: string, variables?: Record<string, unknown>) {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ query, variables }),
  });
  return { status: response.status, json: await response.json() as any };
}
const firstError = (r: { json: any }) => r.json.errors?.[0] && { message: r.json.errors[0].message, code: r.json.errors[0].extensions?.code };

let rpc = 1;
async function mcp(bearer: string, body: unknown, sessionId?: string) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}
const initialize = () => ({ jsonrpc: '2.0', id: rpc++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'b5097', version: '1' } } });
const toolsList = () => ({ jsonrpc: '2.0', id: rpc++, method: 'tools/list', params: {} });

const GRANT = `mutation($input: GrantCreditsInput!) { grantCredits(input: $input) { id amountMicroCents } }`;
const ADJUST = `mutation($input: AdjustCreditsInput!) { adjustCredits(input: $input) { id amountMicroCents } }`;
const grantInput = (sourceId: string) => ({ orgRef: orgId, amountMicroCents: '1000', sourceType: 'stripe-checkout', sourceId });
const adjustInput = (sourceId: string) => ({ orgRef: orgId, amountMicroCents: '-300', sourceType: 'refund', sourceId, note: 'refund' });

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  const mk = (handle: string, roles: ('ADMIN' | 'READER' | 'BILLING')[]) => db.user.create({ data: { id: generateId(), handle, roles } });
  billingUser = (await mk('b5097-svc', ['BILLING'])).id;
  readerUser = (await mk('b5097-reader', ['READER'])).id;
  const admin = (await mk('b5097-admin', ['ADMIN'])).id;
  adminUser = admin;
  const key = async (userId: string) => (await mintUserApiKey(db, { userId, label: 'k', createdBy: userId, issuedVia: 'admin' })).rawKey;
  billingKey = await key(billingUser);
  readerKey = await key(readerUser);
  adminKey = await key(admin);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'b5097-org', urn: `b5097-${generateId().slice(-6)}` } })).id;
});
afterEach(() => { delete process.env.MCP_SERVING_MODE; });

describe('#5097 GraphQL: a BILLING-only principal reaches the two ledger writes and nothing else', () => {
  it('grantCredits and adjustCredits still write for the BILLING key', async () => {
    const g = await gql(GRANT, billingKey, { input: grantInput('cs_1') });
    expect(g.json.errors).toBeUndefined();
    expect(g.json.data.grantCredits.amountMicroCents).toBe('1000');
    const a = await gql(ADJUST, billingKey, { input: adjustInput('r_1') });
    expect(a.json.errors).toBeUndefined();
    expect(await db.creditLedgerEntry.count({ where: { organizationId: orgId } })).toBe(2);
    // An alias, a fragment and __typename do not change the answer.
    const aliased = await gql(`mutation($input: GrantCreditsInput!) { __typename ...F }
      fragment F on Mutation { g: grantCredits(input: $input) { id } }`, billingKey, { input: grantInput('cs_2') });
    expect(aliased.json.errors).toBeUndefined();
  });

  it('createUserApiKey is refused and mints no key', async () => {
    const before = await db.userApiKey.count({ where: { userId: billingUser } });
    const r = await gql(`mutation { createUserApiKey(label: "successor") { rawKey } }`, billingKey);
    expect(firstError(r)).toEqual(FORBIDDEN);
    expect(r.json.data ?? null).toBeNull();
    expect(await db.userApiKey.count({ where: { userId: billingUser } })).toBe(before);
  });

  // Green on main as well: createOrganization already calls requireRole(ctx, 'READER'), which BILLING fails (#5090).
  // Kept because the issue names it: the guard and that threshold must both hold.
  it('createOrganization is refused and creates nothing', async () => {
    const r = await gql(`mutation { createOrganization(name: "svc-org", urn: "b5097-svc-org") { id } }`, billingKey);
    expect(firstError(r)).toEqual(FORBIDDEN);
    expect(await db.organization.count({ where: { urn: 'b5097-svc-org' } })).toBe(0);
    expect(await db.orgMember.count({ where: { userId: billingUser } })).toBe(0);
  });

  it('acceptInvitation of an invitation addressed to it is refused and consumes nothing', async () => {
    const inv = await db.userInvitation.create({ data: {
      slug: `b5097-${generateId().slice(-8)}`, senderUserId: adminUser, organizationId: orgId, memberRole: 'READER',
    } as never });
    const r = await gql(`mutation($s: String!) { acceptInvitation(slug: $s) }`, billingKey, { s: inv.slug });
    expect(firstError(r)).toEqual(FORBIDDEN);
    expect(await db.orgMember.count({ where: { userId: billingUser } })).toBe(0);
    expect((await db.userInvitation.findUniqueOrThrow({ where: { id: inv.id } })).newUserId).toBeNull();
  });

  it('a query is refused too (no read surface)', async () => {
    const r = await gql(`query { me { id roles } }`, billingKey);
    expect(firstError(r)).toEqual(FORBIDDEN);
  });

  it('an operation that mixes a ledger write with any other field is refused whole, and writes nothing', async () => {
    const r = await gql(`mutation($input: GrantCreditsInput!) { grantCredits(input: $input) { id } createOrganization(name: "mix", urn: "b5097-mix") { id } }`,
      billingKey, { input: grantInput('cs_mix') });
    expect(firstError(r)).toEqual(FORBIDDEN);
    expect(await db.creditLedgerEntry.count({ where: { organizationId: orgId } })).toBe(0);
    expect(await db.organization.count({ where: { urn: 'b5097-mix' } })).toBe(0);
  });

  it('control: a READER and a platform ADMIN keep the role-less surfaces', async () => {
    const reader = await gql(`mutation { createUserApiKey(label: "mine") { rawKey } }`, readerKey);
    expect(reader.json.errors).toBeUndefined();
    const readerMe = await gql(`query { me { id } }`, readerKey);
    expect(readerMe.json.data.me.id).toBe(readerUser);
    const admin = await gql(`mutation { createOrganization(name: "adm-org", urn: "b5097-adm") { id } }`, adminKey);
    expect(admin.json.errors).toBeUndefined();
  });

  it('only BILLING ALONE is refused: a user with no roles, and BILLING beside another role (a #5098 merge), keep their reach', async () => {
    await db.user.update({ where: { id: readerUser }, data: { roles: [] } });
    expect((await gql(`query { me { id } }`, readerKey)).json.data?.me?.id).toBe(readerUser);
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING', 'READER'] } });
    expect((await gql(`query { me { id } }`, readerKey)).json.data?.me?.id).toBe(readerUser);
  });

  it('a root selection too deep to enumerate is refused (fail closed), even when it only reads', async () => {
    const depth = 70;
    const query = `query { ${'... on Query { '.repeat(depth)}me { id }${' }'.repeat(depth)} }`;
    const r = await gql(query, billingKey);
    expect(firstError(r)).toEqual(FORBIDDEN);
    expect(r.json.data ?? null).toBeNull();
  });

  it('the refusal follows the stored row: the same key is refused once its user becomes BILLING-only, and admitted when it stops', async () => {
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    expect(firstError(await gql(`query { me { id } }`, readerKey))).toEqual(FORBIDDEN);
    await db.user.update({ where: { id: readerUser }, data: { roles: ['READER'] } });
    expect((await gql(`query { me { id } }`, readerKey)).json.data.me.id).toBe(readerUser);
  });
});

describe('#5097 the other credentialed HTTP routes', () => {
  it('/graphql/schema answers 403 FORBIDDEN for the BILLING key and the SDL for a READER', async () => {
    const billing = await fetch(`${base}/graphql/schema`, { headers: { authorization: `Bearer ${billingKey}` } });
    expect(billing.status).toBe(403);
    expect(await billing.json()).toEqual({ error: 'Forbidden', code: 'FORBIDDEN' });
    const reader = await fetch(`${base}/graphql/schema`, { headers: { authorization: `Bearer ${readerKey}` } });
    expect(reader.status).toBe(200);
  });

  it('POST /sessions/:id/outcome answers 403 for the BILLING key on its own session and writes nothing', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'A', urn: `${orgId}:a` } as never });
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, userId: billingUser } as never });
    const res = await fetch(`${base}/sessions/${session.id}/outcome`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${billingKey}` }, body: JSON.stringify({ outcome: 1 }),
    });
    expect(res.status).toBe(403);
    expect((await db.session.findUniqueOrThrow({ where: { id: session.id } })).outcome).toBeNull();
  });
});

describe('#5097 the JWT and cookie routes', () => {
  it('GET /auth/me answers 403 FORBIDDEN for a BILLING-only JWT and the profile for a READER', async () => {
    const billing = await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${await signJwt({ sub: billingUser, roles: ['BILLING'] })}` } });
    expect(billing.status).toBe(403);
    expect(await billing.json()).toEqual({ error: 'Forbidden', code: 'FORBIDDEN' });
    const reader = await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${await signJwt({ sub: readerUser, roles: ['READER'] })}` } });
    expect(reader.status).toBe(200);
    expect(((await reader.json()) as { id: string }).id).toBe(readerUser);
  });

  it('GET /auth/me judges the stored row, not the JWT claim: a READER-claimed JWT of a BILLING-only user is refused', async () => {
    const res = await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${await signJwt({ sub: billingUser, roles: ['READER'] })}` } });
    expect(res.status).toBe(403);
  });

  const REDIRECT = 'https://client.example.com/callback';
  const RESOURCE = 'https://hadron.example/mcp';
  const clientId = `dcr_${'c'.repeat(32)}`;
  const authorizeUrl = () => `${base}/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256', resource: RESOURCE, state: 's5097',
  })}`;
  const cookieOf = async (userId: string) => `hadron_token=${await signJwt({ sub: userId, roles: [] })}`;
  const denied = (r: Response) => {
    expect(r.status).toBe(302);
    const u = new URL(r.headers.get('location')!);
    expect(`${u.origin}${u.pathname}`).toBe(REDIRECT);
    expect(u.searchParams.get('error')).toBe('access_denied');
    expect(u.searchParams.get('state')).toBe('s5097');
    expect(u.searchParams.has('code')).toBe(false);
  };

  it('the OAuth consent page is refused for a BILLING-only user: access_denied, no consent page, no code', async () => {
    await db.oAuthClient.create({ data: { clientId, clientName: 'B5097 Client', redirectUris: [REDIRECT] } });
    denied(await fetch(authorizeUrl(), { redirect: 'manual', headers: { cookie: await cookieOf(billingUser) } }));
    expect(await db.authCode.count()).toBe(0);
    // Control: a READER gets the consent page.
    const reader = await fetch(authorizeUrl(), { redirect: 'manual', headers: { cookie: await cookieOf(readerUser) } });
    expect(reader.status).toBe(200);
  });

  it('the refusal follows redirect_uri validation: an unregistered redirect_uri is never redirected to, for a BILLING-only user', async () => {
    await db.oAuthClient.create({ data: { clientId, clientName: 'B5097 Client', redirectUris: [REDIRECT] } });
    const url = authorizeUrl().replace(encodeURIComponent(REDIRECT), encodeURIComponent('https://evil.example/cb'));
    const res = await fetch(url, { redirect: 'manual', headers: { cookie: await cookieOf(billingUser) } });
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(await db.authCode.count()).toBe(0);
    // #5540 item 1 (Gravitus N1 on #5521): a READER control with the same unregistered redirect_uri gets the same 400,
    // byte for byte, so the 400 comes from validateClientAndRedirectUri ahead of the billing check, not from it.
    const reader = await fetch(url, { redirect: 'manual', headers: { cookie: await cookieOf(readerUser) } });
    expect(reader.status).toBe(400);
    expect(reader.headers.get('location')).toBeNull();
    expect(await reader.text()).toBe(await res.text());
    expect(await db.authCode.count()).toBe(0);
  });

  it('the consent approve is refused when the user became BILLING-only after the page: access_denied, no code minted', async () => {
    await db.oAuthClient.create({ data: { clientId, clientName: 'B5097 Client', redirectUris: [REDIRECT] } });
    const cookie = await cookieOf(readerUser);
    const page = await fetch(authorizeUrl(), { redirect: 'manual', headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    const fields: Record<string, string> = {
      _csrf: html.match(/name="_csrf"\s+value="([^"]+)"/)![1], decision: 'approve', client_id: clientId, redirect_uri: REDIRECT,
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: RESOURCE, scope: 'mcp', state: 's5097',
      grant_proof: html.match(/name="grant_proof"\s+value="([^"]+)"/)![1],
    };
    const csrfCookie = page.headers.get('set-cookie')!.match(/_hadron_csrf=([^;]+)/)![1];
    const post = () => fetch(`${base}/oauth/authorize`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${cookie}; _hadron_csrf=${csrfCookie}` },
      body: new URLSearchParams(fields).toString(),
    });
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    denied(await post());
    expect(await db.authCode.count()).toBe(0);
    // Control: the same form approves once the user is a READER again.
    await db.user.update({ where: { id: readerUser }, data: { roles: ['READER'] } });
    const ok = await post();
    expect(ok.status).toBe(302);
    expect(new URL(ok.headers.get('location')!).searchParams.get('code')).toMatch(/^[0-9a-f]{64}$/);
    expect(await db.authCode.count()).toBe(1);
  });
});

describe('#5097 /mcp', () => {
  it('a new connection is refused 403 for the BILLING key; a READER opens one', async () => {
    const refused = await mcp(billingKey, initialize());
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'Forbidden', code: 'FORBIDDEN' });
    expect(refused.headers.get('mcp-session-id')).toBeNull();
    const ok = await mcp(readerKey, initialize());
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it('sessionless serving refuses the BILLING key too', async () => {
    process.env.MCP_SERVING_MODE = 'sessionless';
    const refused = await mcp(billingKey, toolsList());
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'Forbidden', code: 'FORBIDDEN' });
  });

  it('a connection opened before the user became BILLING-only is refused on its next request', async () => {
    const opened = await mcp(readerKey, initialize());
    expect(opened.status).toBe(200);
    await opened.text();
    const sessionId = opened.headers.get('mcp-session-id')!;
    await (await mcp(readerKey, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).text();
    const before = await mcp(readerKey, toolsList(), sessionId);
    expect(before.status).toBe(200);
    await before.text();
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    const after = await mcp(readerKey, toolsList(), sessionId);
    expect(after.status).toBe(403);
    expect(await after.json()).toMatchObject({ error: 'Forbidden', code: 'FORBIDDEN' });
  });
  it('a live session id of ANOTHER principal answers the BILLING key 404, the same as an unknown id (no existence oracle)', async () => {
    const opened = await mcp(readerKey, initialize());
    expect(opened.status).toBe(200);
    await opened.text();
    const foreign = await mcp(billingKey, toolsList(), opened.headers.get('mcp-session-id')!);
    const unknown = await mcp(billingKey, toolsList(), '00000000-0000-4000-8000-000000000000');
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await foreign.text()).toBe(await unknown.text());
  });

  it('the SSE GET on a connection opened before the user became BILLING-only is refused 403', async () => {
    const opened = await mcp(readerKey, initialize());
    expect(opened.status).toBe(200);
    await opened.text();
    const sessionId = opened.headers.get('mcp-session-id')!;
    const initialized = await mcp(readerKey, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
    expect(initialized.status).toBe(202);
    await initialized.text();
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    const stream = await fetch(`${base}/mcp`, {
      headers: { authorization: `Bearer ${readerKey}`, accept: 'text/event-stream', 'mcp-session-id': sessionId },
    });
    expect(stream.status).toBe(403);
    expect(await stream.json()).toMatchObject({ error: 'Forbidden', code: 'FORBIDDEN' });
  });
});

describe('#5097 roles come from the stored row, never a credential claim', () => {
  it('/graphql refuses a sign-in JWT that claims READER for a BILLING-only user', async () => {
    const jwt = await signJwt({ sub: billingUser, roles: ['READER'] });
    expect(firstError(await gql('{ me { id } }', jwt))).toEqual(FORBIDDEN);
    // Control: the same claim for a stored READER is admitted.
    expect((await gql('{ me { id } }', await signJwt({ sub: readerUser, roles: ['BILLING'] }))).json.data?.me?.id).toBe(readerUser);
  });

  it('/mcp refuses a sign-in JWT that claims READER for a BILLING-only user; the same claim for a stored READER opens', async () => {
    const refused = await mcp(await signJwt({ sub: billingUser, roles: ['READER'] }), initialize());
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'Forbidden', code: 'FORBIDDEN' });
    const ok = await mcp(await signJwt({ sub: readerUser, roles: ['BILLING'] }), initialize());
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it('a context with no user is never billing-only, whatever roles it carries', () => {
    expect(isBillingOnlyPrincipal({ roles: ['BILLING'] })).toBe(false);
    expect(isBillingOnlyPrincipal({ userId: 'u', roles: ['BILLING'] })).toBe(true);
    // A user context with no roles is not billing-only, by design: every credential path that resolves a user fills
    // `roles` from the stored row (the two pins above), and an internal context that carries a user but no roles (a
    // run's authoring principal) must not be refused as if it were BILLING.
    expect(isBillingOnlyPrincipal({ userId: 'u' })).toBe(false);
  });
});

/**
 * Peter's condition on declining the blind review's P2-1(a) (chat #157709): `isBillingOnlyPrincipal` treats a user
 * context with no `roles` as not billing-only, so its safety rests on every USER CREDENTIAL path filling `roles` from
 * the stored row. One pin per path: each credential is issued or signed while (or claiming) the user is not BILLING,
 * the stored row then says BILLING-only, and the next request is refused.
 */
describe('#5097 every user credential path fills roles from the stored row', () => {
  it('sign-in JWT: a token signed with roles [] is refused once the row says BILLING', async () => {
    const jwt = await signJwt({ sub: readerUser, roles: [] });
    expect((await gql('{ me { id } }', jwt)).json.data?.me?.id).toBe(readerUser);
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    expect(firstError(await gql('{ me { id } }', jwt))).toEqual(FORBIDDEN);
  });

  it('hdr_user key: a key minted for a READER is refused once the row says BILLING', async () => {
    expect((await gql('{ me { id } }', readerKey)).json.data?.me?.id).toBe(readerUser);
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    expect(firstError(await gql('{ me { id } }', readerKey))).toEqual(FORBIDDEN);
  });

  it('OAuth access token: issued through consent and /oauth/token to a READER, refused on /mcp and /graphql once the row says BILLING; a code approved before the demotion and redeemed after it yields a token refused the same way', async () => {
    const REDIRECT = 'https://client.example.com/callback';
    const clientId = `dcr_${'d'.repeat(32)}`;
    const resource = `${base}/mcp`;
    await db.oAuthClient.create({ data: { clientId, clientName: 'B5097 Token Client', redirectUris: [REDIRECT] } });
    const cookie = `hadron_token=${await signJwt({ sub: readerUser, roles: [] })}`;
    // #5540 item 2: `account` beside `mcp`, so the token reaches /graphql at all. An `mcp`-only token is refused there by
    // the OAuth scope check before billingOnlyPlugin runs, which would leave the plugin unpinned.
    const scope = 'mcp account';
    const approve = async () => {
      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const page = await fetch(`${base}/oauth/authorize?${new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
        code_challenge_method: 'S256', resource, scope,
      })}`, { redirect: 'manual', headers: { cookie } });
      expect(page.status).toBe(200);
      const html = await page.text();
      const post = await fetch(`${base}/oauth/authorize`, {
        method: 'POST', redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `${cookie}; _hadron_csrf=${page.headers.get('set-cookie')!.match(/_hadron_csrf=([^;]+)/)![1]}`,
        },
        body: new URLSearchParams({
          _csrf: html.match(/name="_csrf"\s+value="([^"]+)"/)![1], decision: 'approve', client_id: clientId,
          redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource, scope,
          grant_proof: html.match(/name="grant_proof"\s+value="([^"]+)"/)![1],
        }).toString(),
      });
      expect(post.status).toBe(302);
      return { code: new URL(post.headers.get('location')!).searchParams.get('code')!, verifier };
    };
    const redeem = async ({ code, verifier }: { code: string; verifier: string }) => {
      const res = await fetch(`${base}/oauth/token`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, resource }).toString(),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { access_token: string }).access_token;
    };
    const token = await redeem(await approve());
    const pending = await approve(); // approved while still a READER, redeemed after the demotion below
    const ok = await mcp(token, initialize());
    expect(ok.status).toBe(200);
    await ok.text();
    expect((await gql('{ me { id } }', token)).json.data?.me?.id).toBe(readerUser);
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    for (const t of [token, await redeem(pending)]) {
      const refused = await mcp(t, initialize());
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: 'Forbidden', code: 'FORBIDDEN' });
      // #5540 item 2 (Gravitus N2 on #5521): the same token is refused on /graphql too, FORBIDDEN from billingOnlyPlugin.
      const gqlRefused = await gql('{ me { id } }', t);
      expect(firstError(gqlRefused)).toEqual(FORBIDDEN);
      expect(gqlRefused.json.data ?? null).toBeNull();
    }
  });

  it('MCP refresh: an open connection re-reads the row before each request (see the /mcp pins: refused on its next POST and on its SSE GET)', async () => {
    const opened = await mcp(readerKey, initialize());
    expect(opened.status).toBe(200);
    await opened.text();
    const sessionId = opened.headers.get('mcp-session-id')!;
    const initialized = await mcp(readerKey, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
    expect(initialized.status).toBe(202);
    await initialized.text();
    await db.user.update({ where: { id: readerUser }, data: { roles: ['BILLING'] } });
    expect((await mcp(readerKey, toolsList(), sessionId)).status).toBe(403);
  });
});
