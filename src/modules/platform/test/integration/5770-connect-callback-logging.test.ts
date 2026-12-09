/**
 * #5770 — connect-callback logging and coverage follow-ups from the #5748 review (cor:api:260:01: the caller gets a
 * stable code, the detail goes to the server log under the request id).
 *
 *   1. The fault arm's log line carries the request id, and it is the response's own `X-Request-Id`.
 *   2. The re-check arm's operational fault logs through `logInternalFault` with the request id (it used a bare
 *      `console.error` with none).
 *   3. An unmapped provider `error` is logged: only that value, cut at 200 characters, with control characters (C0, C1,
 *      DEL, U+2028/U+2029) collapsed so a CRLF-bearing value cannot plant a second log line. A repeated `error`
 *      parameter (an array) is logged too and never fails the callback. The redirect keeps carrying `provider_error`.
 *      Both arms (portal and GraphQL origin) log.
 *   5. Coverage: an authority refusal is `not_authorized` and logs nothing; the orphan tool connection is torn down on
 *      a fault after a successful exchange; the GraphQL-origin page carries only the stable code.
 *
 * Real Express app over HTTP, real database; the provider tool is mocked, the callback is driven with a fabricated code.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpServer, type Server } from 'node:http';

vi.mock('../../lib/emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/emailClient.js')>()),
  createToolConnection: vi.fn(async () => ({
    id: 'tool-conn-5770',
    provider: 'gmail',
    mailboxEmail: 'owner@connect5770.example',
    displayName: 'Owner',
  })),
  deleteToolConnection: vi.fn(async () => {}),
  subscribeToolFolder: vi.fn(async () => ({})),
}));

/** The re-check arm's role read fails ONCE when armed (an operational fault, not a refusal); otherwise the real one. */
const recheck = vi.hoisted(() => ({ failNext: false }));
vi.mock('../../../auth/middleware/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../auth/middleware/auth.js')>();
  return {
    ...actual,
    getCurrentUserRoles: (async (...args: Parameters<typeof actual.getCurrentUserRoles>) => {
      if (recheck.failNext) {
        recheck.failNext = false;
        throw new Error('RECHECK-DB-DOWN connection to 10.0.0.9:5432 refused');
      }
      return actual.getCurrentUserRoles(...args);
    }) as typeof actual.getCurrentUserRoles,
  };
});

import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { issueExchangeStartNonce } from '../../../auth/auth/authHandoff.js';
import { createToolConnection, deleteToolConnection } from '../../lib/emailClient.js';
import { confirmConnect } from '../../../../shared/test/connectInterstitial.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

const FRONTEND = 'https://portal.example';
const ROUTE = 'gmail';
const PROVIDER = 'gmail';
const LOG_PREFIX = 'gmail-oauth';
const ENV_KEYS = ['BASE_URL', 'FRONTEND_URL', 'GMAIL_CLIENT_ID'];
const savedEnv: Record<string, string | undefined> = {};
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

let server: Server;
let baseUrl: string;
let adminId: string;
let orgId: string;
let consoleErrorSpy: MockInstance<typeof console.error>;
let consoleWarnSpy: MockInstance<typeof console.warn>;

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
  // mockReset (not clearAllMocks) drops once-implementations a test queued and did not consume.
  vi.mocked(createToolConnection).mockReset();
  vi.mocked(deleteToolConnection).mockReset();
  recheck.failNext = false;
  await cleanDb(db);
  process.env.BASE_URL = baseUrl;
  process.env.FRONTEND_URL = FRONTEND;
  process.env.GMAIL_CLIENT_ID = 'gmail-client-id.example';
  const admin = await db.user.create({ data: { githubId: 577001, githubUsername: 'cblog-admin', roles: ['READER'] } });
  adminId = admin.id;
  const org = await db.organization.create({ data: { name: 'Cblog Org', urn: 'cblog-org' } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
  consoleWarnSpy.mockRestore();
});

/**
 * Redeem a nonce at the browser leg, run `beforeCallback`, then call the callback with `callbackQuery` (which carries
 * no `state`; it is appended). Returns the raw callback response.
 */
async function callback(
  callbackQuery: string,
  opts: { origin?: 'portal' | 'graphql'; flowId?: string; beforeCallback?: () => Promise<void> | void } = {},
) {
  const nonce = await issueExchangeStartNonce({
    userId: adminId,
    orgId,
    redirect: '/app/dashboard',
    provider: PROVIDER,
    origin: opts.origin ?? 'portal',
    flowId: opts.flowId,
  });
  const auth = await confirmConnect(`${baseUrl}/auth/${ROUTE}?nonce=${nonce}`);
  expect(auth.status).toBe(302);
  const state = new URL(auth.headers.get('location')!).searchParams.get('state')!;
  await opts.beforeCallback?.();
  return fetch(`${baseUrl}/auth/${ROUTE}/callback?${callbackQuery}&state=${state}`, { redirect: 'manual' });
}

/** The `internal_fault` lines `logInternalFault` wrote: `[prefix] internal_fault`, { requestId, site, error }. */
function internalFaultLines(): Array<{ requestId: unknown; site: unknown; error: unknown }> {
  return consoleErrorSpy.mock.calls
    .filter((c) => c[0] === `[${LOG_PREFIX}] internal_fault`)
    .map((c) => c[1] as { requestId: unknown; site: unknown; error: unknown });
}

const UNMAPPED_MARKER = `[${LOG_PREFIX}] provider_error_unmapped`;
const UNMAPPED_PREFIX = `${UNMAPPED_MARKER} `;

/**
 * The unmapped-provider-error lines: ONE string argument, `[prefix] provider_error_unmapped {json}`, on a single physical
 * line (BLIND F2: an object argument would be laid out by the console's inspector, which can break lines). Any call that
 * STARTS with the marker is collected, the old two-argument shape included (BLIND delta F3), so a zero-warning assertion
 * sees it and the shape checks below fail on it.
 */
function unmappedLines(): Array<Record<string, unknown>> {
  return consoleWarnSpy.mock.calls
    .filter((c) => typeof c[0] === 'string' && c[0].startsWith(UNMAPPED_MARKER))
    .map((c) => {
      expect(c).toHaveLength(1);
      const line = c[0] as string;
      expect(line.startsWith(UNMAPPED_PREFIX)).toBe(true);
      expect(line).not.toMatch(CONTROL);
      return JSON.parse(line.slice(UNMAPPED_PREFIX.length)) as Record<string, unknown>;
    });
}

async function newFlow(): Promise<string> {
  const id = `flow-5770-${Math.random().toString(16).slice(2)}`;
  await db.connectionFlow.create({ data: { id, userId: adminId, organizationId: orgId, provider: PROVIDER } });
  return id;
}

describe('item 1: the fault log carries the response request id', () => {
  it('a mid-exchange fault logs requestId === X-Request-Id (non-empty)', async () => {
    vi.mocked(createToolConnection).mockRejectedValueOnce(new Error('TOOL-DOWN'));
    const res = await callback('code=c');
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).searchParams.get('exchangeError')).toBe('server_error');
    const header = res.headers.get('x-request-id');
    expect(header).toMatch(/^[0-9a-f-]{36}$/);
    const lines = internalFaultLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].requestId).toBe(header);
    expect(lines[0].site).toBe(`${ROUTE}/callback`);
  });
});

describe('item 2: the re-check arm logs through logInternalFault', () => {
  it('an operational re-check fault logs one internal_fault line with the request id; redirect is server_error', async () => {
    const res = await callback('code=c', { beforeCallback: () => void (recheck.failNext = true) });
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    expect(new URL(location).searchParams.get('exchangeError')).toBe('server_error');
    expect(location).not.toContain('RECHECK-DB-DOWN');
    const lines = internalFaultLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].requestId).toBe(res.headers.get('x-request-id'));
    expect(lines[0].site).toBe(`${ROUTE}/callback/re-check`);
    expect(String((lines[0].error as Error).message)).toContain('RECHECK-DB-DOWN');
    // no bare console.error besides the one fault line
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(createToolConnection).not.toHaveBeenCalled();
  });
});

describe('item 3: an unmapped provider error is logged, cut and sanitized', () => {
  it('logs only the error value under the request id; the redirect stays provider_error', async () => {
    const res = await callback('error=some_vendor_failure&code=SECRET-CODE');
    const location = res.headers.get('location')!;
    expect(new URL(location).searchParams.get('exchangeError')).toBe('provider_error');
    expect(location).not.toContain('some_vendor_failure');
    const lines = unmappedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      requestId: res.headers.get('x-request-id'),
      site: `${ROUTE}/callback`,
      error: 'some_vendor_failure',
      sanitizedCodePointLength: 'some_vendor_failure'.length,
      truncated: false,
    });
    // only the error field: never the code or the state
    const all = JSON.stringify(consoleWarnSpy.mock.calls) + JSON.stringify(consoleErrorSpy.mock.calls);
    expect(all).not.toContain('SECRET-CODE');
    expect(createToolConnection).not.toHaveBeenCalled();
  });

  it('a mapped RFC 6749 code is not logged', async () => {
    await callback('error=access_denied');
    expect(unmappedLines()).toHaveLength(0);
  });

  it('cuts at 200 characters', async () => {
    const long = 'A'.repeat(500);
    await callback(`error=${long}`);
    const [line] = unmappedLines();
    expect(line.error).toBe('A'.repeat(200));
    expect(line.sanitizedCodePointLength).toBe(500);
    expect(line.truncated).toBe(true);
  });

  it('cuts at 200 code points, never inside a surrogate pair', async () => {
    // 199 ASCII then an astral character (two UTF-16 units) straddling unit 200: a UTF-16 slice would split it.
    const value = `${'B'.repeat(199)}\u{1F600}tail`;
    await callback(`error=${encodeURIComponent(value)}`);
    const [line] = unmappedLines();
    expect(line.error).toBe(`${'B'.repeat(199)}\u{1F600}`);
    expect(line.sanitizedCodePointLength).toBe(204);
    expect(line.truncated).toBe(true);
  });

  it('a request with no state, or a replayed state, writes no warning', async () => {
    const noState = await fetch(`${baseUrl}/auth/${ROUTE}/callback?error=unknown_vendor_text`, { redirect: 'manual' });
    expect(new URL(noState.headers.get('location')!).searchParams.get('exchangeError')).toBe('provider_error');
    const unknown = await fetch(`${baseUrl}/auth/${ROUTE}/callback?error=unknown_vendor_text&state=deadbeef`, {
      redirect: 'manual',
    });
    expect(new URL(unknown.headers.get('location')!).searchParams.get('exchangeError')).toBe('provider_error');
    expect(unmappedLines()).toHaveLength(0);

    // The first use of a live state logs once; replaying the same state logs nothing more.
    let state = '';
    await callback('error=first_vendor_text', {
      beforeCallback: () => undefined,
    }).then((r) => {
      state = new URL(r.url).searchParams.get('state')!;
    });
    expect(unmappedLines()).toHaveLength(1);
    const replay = await fetch(`${baseUrl}/auth/${ROUTE}/callback?error=replayed_vendor_text&state=${state}`, {
      redirect: 'manual',
    });
    expect(new URL(replay.headers.get('location')!).searchParams.get('exchangeError')).toBe('provider_error');
    expect(unmappedLines()).toHaveLength(1);
    expect(JSON.stringify(consoleWarnSpy.mock.calls)).not.toContain('replayed_vendor_text');
  });

  it('an expired pending state writes no warning', async () => {
    const realNow = Date.now;
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      const res = await callback('error=late_vendor_text', {
        // Past the pending state's 10-minute life, only for the callback request.
        beforeCallback: () => void nowSpy.mockImplementation(() => realNow() + 11 * 60 * 1000),
      });
      expect(new URL(res.headers.get('location')!).searchParams.get('exchangeError')).toBe('provider_error');
    } finally {
      nowSpy.mockRestore();
    }
    expect(unmappedLines()).toHaveLength(0);
  });

  it('a CRLF-bearing value cannot forge a second log line', async () => {
    const forged = encodeURIComponent('x\r\n[gmail] internal_fault {"requestId":"forged"}\u0085\u2028\u0000end');
    const res = await callback(`error=${forged}`);
    expect(new URL(res.headers.get('location')!).searchParams.get('exchangeError')).toBe('provider_error');
    const [line] = unmappedLines();
    expect(typeof line.error).toBe('string');
    expect(line.error as string).not.toMatch(CONTROL);
    expect(line.error).toBe('x  [gmail] internal_fault {"requestId":"forged"}   end');
    expect(internalFaultLines()).toHaveLength(0);
  });

  it('bidi format characters are neutralized', async () => {
    await callback(`error=${encodeURIComponent('a\u202eb\u2066c\u200fd\u061ce')}`);
    const [line] = unmappedLines();
    expect(line.error).toBe('a b c d e');
  });

  it('a repeated error parameter (an array) is logged and does not fail the callback', async () => {
    const res = await callback('error=access_denied&error=evil%0D%0Aline');
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).searchParams.get('exchangeError')).toBe('provider_error');
    const [line] = unmappedLines();
    expect(line.error).toBe('["access_denied","evil\\r\\nline"]');
    expect(line.error as string).not.toMatch(CONTROL);
  });

  it('a bracket-syntax error parameter (an object) is serialized, sanitized and does not fail the callback', async () => {
    // Express 4's extended (qs) query parser turns error[a]=...&error[b]=... into an object.
    const res = await callback('error[a]=x%0D%0Ay&error[b]=z');
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).searchParams.get('exchangeError')).toBe('provider_error');
    const [line] = unmappedLines();
    expect(line.error).toBe('{"a":"x\\r\\ny","b":"z"}');
    expect(line.error as string).not.toMatch(CONTROL);
  });

  it('the GraphQL-origin arm logs it too and its page carries only provider_error', async () => {
    const flowId = await newFlow();
    const res = await callback('error=vendor%0Aboom', { origin: 'graphql', flowId });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<code>provider_error</code>');
    expect(html).not.toContain('vendor');
    const [line] = unmappedLines();
    expect(line.error).toBe('vendor boom');
    expect(line.requestId).toBe(res.headers.get('x-request-id'));
    const flow = await db.connectionFlow.findUnique({ where: { id: flowId } });
    expect(flow?.failureCode).toBe('provider_error');
  });
});

describe('item 5: coverage', () => {
  it('an authority refusal at the re-check is not_authorized and logs nothing', async () => {
    const res = await callback('code=c', {
      beforeCallback: async () => {
        await db.orgMember.updateMany({ where: { organizationId: orgId, userId: adminId }, data: { role: 'READER' } });
      },
    });
    expect(new URL(res.headers.get('location')!).searchParams.get('exchangeError')).toBe('not_authorized');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(createToolConnection).not.toHaveBeenCalled();
  });

  it('a fault after a successful exchange tears the orphan tool connection down', async () => {
    // A NUL byte is refused by Postgres, so the first write after the exchange faults.
    vi.mocked(createToolConnection).mockResolvedValueOnce({
      id: 'tool-conn-orphan-5770',
      provider: 'gmail',
      mailboxEmail: 'nul\u0000@connect5770.example',
      displayName: 'Orphan',
    } as Awaited<ReturnType<typeof createToolConnection>>);
    const res = await callback('code=c');
    expect(new URL(res.headers.get('location')!).searchParams.get('exchangeError')).toBe('server_error');
    expect(createToolConnection).toHaveBeenCalledTimes(1);
    expect(deleteToolConnection).toHaveBeenCalledWith('gmail', 'tool-conn-orphan-5770');
    expect(internalFaultLines()).toHaveLength(1);
    expect(await db.exchangeConnection.count()).toBe(0);
  });

  it('the GraphQL-origin fault page carries only the stable code', async () => {
    const flowId = await newFlow();
    vi.mocked(createToolConnection).mockRejectedValueOnce(new Error('SECRET-INTERNAL tool said no'));
    const res = await callback('code=c', { origin: 'graphql', flowId });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('<code>connection_failed</code>');
    expect(html).not.toContain('SECRET-INTERNAL');
    const lines = internalFaultLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].requestId).toBe(res.headers.get('x-request-id'));
    const flow = await db.connectionFlow.findUnique({ where: { id: flowId } });
    expect(flow?.failureCode).toBe('connection_failed');
  });
});
