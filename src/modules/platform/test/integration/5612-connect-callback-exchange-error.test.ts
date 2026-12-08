/**
 * #5612 — the portal-origin connect callback puts only a STABLE CODE in `exchangeError` (cor:api:260:01).
 *
 * Two arms put raw text into the redirect URL, which a browser keeps in history, referrers and logs:
 *   - the final catch: `err.message` of any mid-exchange fault (a Prisma or tool-HTTP error);
 *   - the `oauthError` arm: the caller-typed `error` query value.
 * Now the fault arm is `server_error` (an existing code, so the portal needs no change; the authority refusal stays
 * `not_authorized`), the `oauthError` arm is the provider code when it is in the RFC 6749 set, else `provider_error`,
 * and the detail goes to the server log. One vocabulary on all four providers.
 *
 * Real Express app over HTTP, real database; the provider tool is mocked, the callback is driven with a fabricated code.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { createServer as createHttpServer, type Server } from 'node:http';

vi.mock('../../lib/emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/emailClient.js')>()),
  createToolConnection: vi.fn(async () => ({
    id: 'tool-conn-5612',
    provider: 'gmail',
    mailboxEmail: 'owner@connect.example',
    displayName: 'Owner',
  })),
  deleteToolConnection: vi.fn(async () => {}),
  subscribeToolFolder: vi.fn(async () => ({})),
}));

import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { issueExchangeStartNonce } from '../../../auth/auth/authHandoff.js';
import { confirmConnect } from '../../../../shared/test/connectInterstitial.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

const FRONTEND = 'https://portal.example';
const PROVIDERS = [
  { provider: 'ms-exchange', route: 'microsoft', env: 'MICROSOFT_CLIENT_ID' },
  { provider: 'gmail', route: 'gmail', env: 'GMAIL_CLIENT_ID' },
  { provider: 'google-cal', route: 'google-cal', env: 'GOOGLE_CAL_CLIENT_ID' },
  { provider: 'google-drive', route: 'google-drive', env: 'GOOGLE_DRIVE_CLIENT_ID' },
] as const;
const ENV_KEYS = ['BASE_URL', 'FRONTEND_URL', ...PROVIDERS.map((p) => p.env)];
const savedEnv: Record<string, string | undefined> = {};

const SECRET = 'Invalid prisma.x.create() invocation: connection to 10.0.0.5:5432 refused SECRET-INTERNAL';
const TYPED = 'anything-the-caller-types';

let server: Server;
let baseUrl: string;
let adminId: string;
let orgId: string;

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

/**
 * #5770: mockReset, not clearAllMocks — clearAllMocks keeps a once-implementation a test queued and never consumed, so
 * it would leak into the next test. mockReset drops the queue and restores the vi.fn() default.
 */
async function resetToolMocks(): Promise<void> {
  const { createToolConnection, deleteToolConnection, subscribeToolFolder } = await import('../../lib/emailClient.js');
  for (const m of [createToolConnection, deleteToolConnection, subscribeToolFolder]) vi.mocked(m).mockReset();
}

beforeEach(async () => {
  await resetToolMocks();
  await cleanDb(db);
  process.env.BASE_URL = baseUrl;
  process.env.FRONTEND_URL = FRONTEND;
  for (const p of PROVIDERS) process.env[p.env] = `${p.provider}-client-id.example`;
  const admin = await db.user.create({ data: { githubId: 561201, githubUsername: 'xerr-admin', roles: ['READER'] } });
  adminId = admin.id;
  const org = await db.organization.create({ data: { name: 'Xerr Org', urn: 'xerr-org' } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
});

/** Redeem a portal-origin nonce at the browser leg, then finish the callback with `callbackQuery`. */
async function callback(p: (typeof PROVIDERS)[number], callbackQuery: string) {
  const nonce = await issueExchangeStartNonce({
    userId: adminId,
    orgId,
    redirect: '/app/dashboard',
    provider: p.provider,
    origin: 'portal',
  });
  const auth = await confirmConnect(`${baseUrl}/auth/${p.route}?nonce=${nonce}`);
  expect(auth.status).toBe(302);
  const state = new URL(auth.headers.get('location')!).searchParams.get('state')!;
  const cb = await fetch(`${baseUrl}/auth/${p.route}/callback?${callbackQuery}&state=${state}`, { redirect: 'manual' });
  expect(cb.status).toBe(302);
  return cb.headers.get('location')!;
}

describe.each(PROVIDERS)('$provider', (p) => {
  it('final catch: a mid-exchange fault redirects with `server_error`, never its message', async () => {
    const { createToolConnection } = await import('../../lib/emailClient.js');
    vi.mocked(createToolConnection).mockRejectedValueOnce(new Error(SECRET));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const location = await callback(p, 'code=c');
      const loc = new URL(location);
      expect(loc.searchParams.get('exchangeError')).toBe('server_error');
      expect(location).not.toContain('SECRET-INTERNAL');
      expect(location).not.toContain('10.0.0.5');
      // the detail goes to the log
      expect(inspect(consoleErrorSpy.mock.calls, { depth: 6 })).toContain('SECRET-INTERNAL');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('oauthError arm: caller-typed text is not echoed; an unmapped value is `provider_error`', async () => {
    const location = await callback(p, `error=${TYPED}`);
    const loc = new URL(location);
    expect(loc.searchParams.get('exchangeError')).toBe('provider_error');
    expect(location).not.toContain(TYPED);
    expect(loc.searchParams.get('provider')).toBe(p.provider);
  });

  it('oauthError arm: an RFC 6749 code passes through unchanged', async () => {
    const loc = new URL(await callback(p, 'error=access_denied'));
    expect(loc.searchParams.get('exchangeError')).toBe('access_denied');
  });
});

/**
 * #5770 item 6 (BLIND F5: one test, independent of order): a queued once-implementation that was never consumed is
 * dropped by the same reset the setup hook runs, so the next connect is clean. Under `vi.clearAllMocks()` in
 * resetToolMocks the queued rejection survives and the connect fails with `server_error`.
 */
describe('once-implementations do not leak between tests', () => {
  it('the setup reset drops a queued, unconsumed once-implementation', async () => {
    const gmail = PROVIDERS[1];
    const { createToolConnection } = await import('../../lib/emailClient.js');
    vi.mocked(createToolConnection).mockRejectedValueOnce(new Error('LEAKED-ONCE'));
    const refused = new URL(await callback(gmail, 'error=access_denied'));
    expect(refused.searchParams.get('exchangeError')).toBe('access_denied');
    expect(createToolConnection).not.toHaveBeenCalled();

    await resetToolMocks();

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const loc = new URL(await callback(gmail, 'code=c'));
      expect(loc.searchParams.get('exchangeError')).toBeNull();
      expect(loc.searchParams.get('exchangeConnected')).toBe('1');
      expect(inspect(consoleErrorSpy.mock.calls, { depth: 6 })).not.toContain('LEAKED-ONCE');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
