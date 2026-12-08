/**
 * hadron-server#5540 item 3 (Gravitus blind P3-4 on #5521): does the OAuth consent cookie path admit a SOFT-DELETED
 * user? `getSessionFromCookie` (src/auth/oauth.ts) verified the `hadron_token` JWT and its sign-in root, and never read
 * the user row; `deleteUser` does not end sign-ins, so a deleted user's cookie stayed valid there. Every other JWT
 * site re-reads `deletedAt` (`resolveJwt` in src/middleware/auth.ts since #662, `GET /auth/me`, `authRateIdentity`).
 *
 * The contract pinned here: at consent, a deleted user is the same as no user, for any user (not only BILLING):
 *  - the authorize GET answers the sign-in bounce that an anonymous request gets (no consent page, no CSRF cookie);
 *  - the consent POST answers 401 `Not signed in` and mints no authorization code, even for a form fetched while the
 *    user was live.
 * Both a legacy cookie (no `sid`) and a factor-protected one (a live `SignIn` row) are covered.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { signJwt } from './jwt.js';
import { createSignIn } from './signIn.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { authorizeUrl as authorizeUrlOf, openConsent, type ConsentParams } from '../test/oauthConsentFixture.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;

const REDIRECT = 'https://client.example.com/callback';
// Not `${base}/mcp` (#5585 item 6): a resource naming this server turns the anonymous authorize GET into a 200 page instead
// of the sign-in bounce these pins compare against, so the fixed foreign resource stays.
const RESOURCE = 'https://hadron.example/mcp';
const clientId = `dcr_${'e'.repeat(32)}`;
const params = (): ConsentParams => ({ base, clientId, redirect: REDIRECT, resource: RESOURCE, state: 's5540' });
const authorizeUrl = () => authorizeUrlOf(params());

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId, clientName: 'C5540', redirectUris: [REDIRECT] } });
});

type Roles = ('READER' | 'BILLING' | 'ADMIN')[];
const mkUser = async (roles: Roles) => (await db.user.create({ data: { id: generateId(), handle: `u5540-${generateId().slice(-8)}`, roles } })).id;
/** A legacy cookie (no sid), or a factor-protected one naming a live SignIn row. */
const cookieOf = async (userId: string, withSid: boolean) => {
  const sid = withSid
    ? (await db.$transaction((tx) => createSignIn(tx, { userId, method: 'email', passkeyId: null }))).id
    : undefined;
  return `hadron_token=${await signJwt({ sub: userId, roles: [], ...(sid ? { sid } : {}) })}`;
};
const softDelete = (userId: string) => db.user.update({ where: { id: userId }, data: { deletedAt: new Date(), deletedBy: userId } });

const CASES: Array<{ name: string; roles: Roles; withSid: boolean }> = [
  { name: 'READER, legacy cookie', roles: ['READER'], withSid: false },
  { name: 'READER, live sign-in', roles: ['READER'], withSid: true },
  { name: 'ADMIN, live sign-in', roles: ['ADMIN'], withSid: true },
  { name: 'BILLING-only, legacy cookie', roles: ['BILLING'], withSid: false },
];

describe('#5540 OAuth consent: a soft-deleted user is not signed in', () => {
  it.each(CASES)('authorize GET answers the anonymous sign-in bounce, no consent page ($name)', async ({ roles, withSid }) => {
    const userId = await mkUser(roles);
    const cookie = await cookieOf(userId, withSid);
    if (!roles.includes('BILLING')) {
      // Control: the same cookie gets the consent page while the user is live.
      const live = await fetch(authorizeUrl(), { redirect: 'manual', headers: { cookie } });
      expect(live.status).toBe(200);
    }
    await softDelete(userId);
    const anonymous = await fetch(authorizeUrl(), { redirect: 'manual' });
    expect(anonymous.status).toBe(302);
    const deleted = await fetch(authorizeUrl(), { redirect: 'manual', headers: { cookie } });
    expect(deleted.status).toBe(302);
    expect(deleted.headers.get('location')).toBe(anonymous.headers.get('location'));
    expect(deleted.headers.get('location')).toMatch(/^\/auth\/github\?return_to=/);
    expect(deleted.headers.get('set-cookie') ?? '').not.toMatch(/_hadron_csrf=/);
    expect(await db.authCode.count()).toBe(0);
  });

  it.each(CASES.filter((c) => !c.roles.includes('BILLING')))('consent POST of a form fetched while live answers 401 and mints no code once the user is deleted ($name)', async ({ roles, withSid }) => {
    const userId = await mkUser(roles);
    const cookie = await cookieOf(userId, withSid);
    const { page, post } = await openConsent(params(), cookie);
    expect(page.status).toBe(200);
    await softDelete(userId);
    const res = await post!();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized', error_description: 'Not signed in' });
    expect(res.headers.get('location')).toBeNull();
    expect(await db.authCode.count()).toBe(0);
  });
});
