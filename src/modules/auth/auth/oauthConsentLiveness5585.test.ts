/**
 * hadron-server#5585 (follow-ups to #5559's seats): the OAuth consent liveness read and mint.
 *
 *  - Item 1: a database fault on the liveness read is NOT "not signed in". No anonymous 401 or sign-in bounce, no code.
 *  - Item 2 (cor:aut:020:03, "pending auth codes are destroyed"): a `deleteUser` that commits between the consent
 *    check and the mint must leave no auth code. The mint re-reads `deleted_at` under `FOR SHARE`, so it either sees the
 *    deletion (the same 401) or makes the deletion wait.
 *  - Item 8: ordering and cookie-shape cases. The "cleared deleted_at" case only proves the check reads the CURRENT row on
 *    every request instead of caching a verdict; it is not a restore path (the corpus has none; deletion is erasure).
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { signJwt } from './jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { authorizeUrl as authorizeUrlOf, openConsent, type ConsentParams } from '../test/oauthConsentFixture.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;
const REDIRECT = 'https://client.example.com/callback';
const RESOURCE = 'https://hadron.example/mcp'; // see oauthConsentDeletedUser5540.test.ts for why not `${base}/mcp`
const clientId = `dcr_${'f'.repeat(32)}`;
// The handler reads the cookie's user once per request leg; the read that guards the mint is the last one before it.
const LAST_COOKIE_READ = 2;
const params = (): ConsentParams => ({ base, clientId, redirect: REDIRECT, resource: RESOURCE, state: 's5585' });

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId, clientName: 'C5585', redirectUris: [REDIRECT] } });
});
afterEach(() => { vi.restoreAllMocks(); });

type Roles = ('READER' | 'BILLING' | 'ADMIN')[];
const mkUser = async (roles: Roles) => (await db.user.create({ data: { id: generateId(), handle: `u5585-${generateId().slice(-8)}`, roles } })).id;
const cookieOf = async (userId: string) => `hadron_token=${await signJwt({ sub: userId, roles: [] })}`;
const softDelete = (userId: string) => db.user.update({ where: { id: userId }, data: { deletedAt: new Date(), deletedBy: userId } });

/**
 * Wrap the first single-user read of `userId` made through `db.user` (findFirst or findUnique, whichever the
 * liveness read uses): run `after` once the read has returned, or make it throw.
 */
function hookLivenessRead(userId: string, behaviour: { after?: () => Promise<void>; fail?: Error; nth?: number }) {
  let fired = false;
  let seen = 0; // counted across both methods: one request reads the cookie's user more than once
  for (const method of ['findFirst', 'findUnique'] as const) {
    const original = db.user[method].bind(db.user) as unknown as (args: { where?: { id?: string }; select?: Record<string, boolean> }) => Promise<unknown>;
    vi.spyOn(db.user, method).mockImplementation(((args: { where?: { id?: string }; select?: Record<string, boolean> }) => {
      // The liveness read selects the id alone; the billing read selects roles, so it is not the one hooked.
      if (fired || args?.where?.id !== userId || args.select?.roles) return original(args);
      if (++seen < (behaviour.nth ?? 1)) return original(args);
      fired = true;
      if (behaviour.fail) return Promise.reject(behaviour.fail);
      return original(args).then(async (row) => { await behaviour.after?.(); return row; });
    }) as never);
  }
}

describe('#5585 item 1: a database fault on the liveness read is not "not signed in"', () => {
  // One request reads the cookie's user twice (a middleware pass, then the handler); the fault is injected on each in turn.
  it.each([1, 2])('the consent POST does not answer the anonymous 401 and mints no code (fault on read %i)', async (nth) => {
    const userId = await mkUser(['READER']);
    const cookie = await cookieOf(userId);
    const { post } = await openConsent(params(), cookie);
    hookLivenessRead(userId, { nth, fail: new Error('simulated connection fault') });
    const res = await Promise.race([
      post!().then((r) => ({ status: r.status, body: r.text() })),
      new Promise<{ status: number; body: Promise<string> }>((resolve) => setTimeout(() => resolve({ status: 0, body: Promise.resolve('') }), 8000)),
    ]);
    // Not the anonymous answer, whatever the fault is turned into (a 500 today; a hang would read as status 0 here).
    const text = await res.body;
    expect(`${res.status} ${text}`).not.toMatch(/Not signed in/);
    expect(res.status).not.toBe(401);
    if (nth === 2) expect(res.status).toBe(500); // the handler's own read: a clean 500, not a hang or an unhandled rejection
    expect(await db.authCode.count()).toBe(0);
  }, 20_000);

  it('the authorize GET does not answer the anonymous sign-in bounce', async () => {
    const userId = await mkUser(['READER']);
    const cookie = await cookieOf(userId);
    hookLivenessRead(userId, { fail: new Error('simulated connection fault') });
    const res = await fetch(authorizeUrlOf(params()), { redirect: 'manual', headers: { cookie }, signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (res) expect(res.headers.get('location') ?? '').not.toMatch(/^\/auth\/github\?return_to=/);
    expect(await db.authCode.count()).toBe(0);
  }, 20_000);
});

describe('#5585 item 2: a deletion committed between the consent check and the mint leaves no code', () => {
  it('answers the same 401 and writes no auth_codes row', async () => {
    const userId = await mkUser(['READER']);
    const cookie = await cookieOf(userId);
    const { post, page } = await openConsent(params(), cookie);
    expect(page.status).toBe(200);
    hookLivenessRead(userId, { nth: LAST_COOKIE_READ, after: async () => { await softDelete(userId); } });
    const res = await post!();
    // The hook fired: the deletion really committed between the handler's check and the mint.
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).deletedAt).not.toBeNull();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized', error_description: 'Not signed in' });
    expect(res.headers.get('location')).toBeNull();
    expect(await db.authCode.count()).toBe(0);
  });
});

describe('#5585 item 8: ordering and cookie shapes', () => {
  it('a user who became BILLING-only and was then deleted after the page gets the not-signed-in 401, not access_denied', async () => {
    const userId = await mkUser(['READER']);
    const cookie = await cookieOf(userId);
    const { post } = await openConsent(params(), cookie);
    await db.user.update({ where: { id: userId }, data: { roles: ['BILLING'] } });
    await softDelete(userId);
    const res = await post!();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized', error_description: 'Not signed in' });
    expect(await db.authCode.count()).toBe(0);
  });

  it('an ADMIN with a legacy cookie (no sid) is refused once deleted, and admitted while live', async () => {
    const userId = await mkUser(['ADMIN']);
    const cookie = await cookieOf(userId);
    expect((await fetch(authorizeUrlOf(params()), { redirect: 'manual', headers: { cookie } })).status).toBe(200);
    await softDelete(userId);
    const res = await fetch(authorizeUrlOf(params()), { redirect: 'manual', headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(/^\/auth\/github\?return_to=/);
  });

  // Not a restore path: the corpus has none (deletion is erasure). This only shows the cookie check reads the current
  // row on every request rather than caching an earlier verdict.
  it('reads the current deleted_at on every request, not a cached verdict', async () => {
    const userId = await mkUser(['READER']);
    const cookie = await cookieOf(userId);
    await softDelete(userId);
    expect((await fetch(authorizeUrlOf(params()), { redirect: 'manual', headers: { cookie } })).status).toBe(302);
    await db.user.update({ where: { id: userId }, data: { deletedAt: null, deletedBy: null } });
    expect((await fetch(authorizeUrlOf(params()), { redirect: 'manual', headers: { cookie } })).status).toBe(200);
  });
});
