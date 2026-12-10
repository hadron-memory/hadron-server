/**
 * #5572 (hrn:node:hadronmemory.com:specs:cor:aut:020:03, "Immediate credential cutoff — all kinds"; same class as #5560): a
 * soft-deleted user's still-valid JWT must not mint a mailbox-connect nonce. `POST /auth/{provider}/start` verified the token and
 * took `sub` and `roles` from it without ever reading `users.deleted_at`, so a deleted org ADMIN (live membership row) and a deleted
 * PLATFORM ADMIN/OWNER (whose token roles short-circuit the membership read) both got a nonce.
 *
 * All four providers share one mount (microsoft, gmail, google-cal, google-drive). The refusal is the one existing 401, byte-identical
 * to a token whose subject does not exist at all, and it comes before any nonce row exists. Real Express app over HTTP, real database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpServer, type Server } from 'node:http';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { signJwt } from '../../auth/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

const PROVIDERS = [
  { route: 'microsoft', env: 'MICROSOFT_CLIENT_ID' },
  { route: 'gmail', env: 'GMAIL_CLIENT_ID' },
  { route: 'google-cal', env: 'GOOGLE_CAL_CLIENT_ID' },
  { route: 'google-drive', env: 'GOOGLE_DRIVE_CLIENT_ID' },
] as const;
const ENV_KEYS = ['BASE_URL', 'FRONTEND_URL', ...PROVIDERS.map((p) => p.env)] as const;
const savedEnv: Record<string, string | undefined> = {};

let server: Server;
let baseUrl: string;
let orgId: string;
let adminId: string;
let platformAdminId: string;

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await closeServerIfStarted(server);
});

beforeEach(async () => {
  await cleanDb(db);
  process.env.BASE_URL = baseUrl;
  process.env.FRONTEND_URL = 'https://portal.example';
  for (const p of PROVIDERS) process.env[p.env] = `${p.route}-client-id.example`;
  const org = await db.organization.create({ data: { name: 'Live Gate Org', urn: 'live-gate-org' } });
  orgId = org.id;
  adminId = (await db.user.create({ data: { githubId: 557201, githubUsername: 'gate-admin', roles: ['READER'] } })).id;
  platformAdminId = (await db.user.create({ data: { githubId: 557202, githubUsername: 'gate-platform', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
});

const nonces = () => db.authHandoffCode.count({ where: { kind: { startsWith: 'exchange_start' } } });

async function start(route: string, sub: string, roles: string[]) {
  const jwt = await signJwt({ sub, roles: roles as never });
  const res = await fetch(`${baseUrl}/auth/${route}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ orgId, redirect: '/' }),
  });
  return { status: res.status, body: await res.text() };
}
const softDelete = (id: string) => db.user.update({ where: { id }, data: { deletedAt: new Date() } });

describe.each(PROVIDERS)('#5572 POST /auth/$route/start', ({ route }) => {
  it('control: a live org ADMIN gets a nonce', async () => {
    const r = await start(route, adminId, ['READER']);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).nonce).toEqual(expect.any(String));
    expect(await nonces()).toBe(1);
  });

  it('a soft-deleted org ADMIN with a LIVE membership row is the unknown-subject 401, and no nonce exists', async () => {
    await softDelete(adminId);
    const unknown = await start(route, generateId(), ['READER']);
    expect(unknown.status).toBe(401);
    const r = await start(route, adminId, ['READER']);
    expect(r).toEqual(unknown); // byte-identical: nothing tells a deleted user apart from a bad token
    expect(await nonces()).toBe(0);
  });

  it('a soft-deleted PLATFORM ADMIN whose token roles never reach the membership read is the same 401, and no nonce exists', async () => {
    // not a member of the org: the platform role short-circuits requireOrgRole, so only a liveness read can refuse this token
    expect((await start(route, platformAdminId, ['ADMIN'])).status).toBe(200); // control while live
    await db.authHandoffCode.deleteMany({});
    await softDelete(platformAdminId);
    const unknown = await start(route, generateId(), ['ADMIN']);
    const r = await start(route, platformAdminId, ['ADMIN']);
    expect(r).toEqual(unknown);
    expect(r.status).toBe(401);
    expect(await nonces()).toBe(0);
  });

  it('a failed liveness read is a 500, never the bad-token 401, and mints nothing', async () => {
    // Rate admission's identity lookup selects `id`; the handler's roles read (getCurrentUserRoles) selects `roles` alone.
    const real = db.user.findFirst.bind(db.user);
    let seen = 0;
    const spy = vi.spyOn(db.user, 'findFirst').mockImplementation(((args: any) =>
      args?.where?.deletedAt === null && Object.keys(args.select ?? {}).join() === 'roles' && ++seen >= 1
        ? Promise.reject(new Error('connection lost')) : real(args)) as never);
    try {
      const r = await start(route, adminId, ['READER']);
      expect(seen).toBe(1); // the handler's read was reached, so the 500 below is its answer
      expect(r.status).toBe(500);
      expect(r.body).not.toContain('connection lost');
      expect(await nonces()).toBe(0);
    } finally { spy.mockRestore(); }
  });

  it('a token whose subject is empty is the bad-token 401 and mints nothing', async () => {
    const r = await start(route, '', ['READER']);
    expect(r.status).toBe(401);
    expect(await nonces()).toBe(0);
  });

  it('a live platform ADMIN demoted since the token was signed is refused by the org gate (403), no nonce: roles come from the row, not the claim', async () => {
    expect((await start(route, platformAdminId, ['ADMIN'])).status).toBe(200); // control while still ADMIN
    await db.authHandoffCode.deleteMany({});
    await db.user.update({ where: { id: platformAdminId }, data: { roles: ['READER'] } });
    const r = await start(route, platformAdminId, ['ADMIN']); // the old token still claims ADMIN; not an org member
    expect(r.status).toBe(403);
    expect(await nonces()).toBe(0);
  });
});
