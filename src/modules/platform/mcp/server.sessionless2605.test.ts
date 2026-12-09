/**
 * #2605 — sessionless serving of /mcp, behind `MCP_SERVING_MODE=sessionless` (off by default; ruling 8, Holger
 * 2026-11-20).
 *
 * Over the REAL HTTP boundary and the real Express app: what is under test is what a client sees, and that the server
 * holds nothing between two requests. The default mode is pinned too, so this path cannot start serving by accident.
 *
 * Not covered here, on purpose: a named session supplying the App and memory for a call (the next slice), and real
 * client applications (the client-compatibility slice).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../test/appWithKey.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey, type OAuthScope } from '../../auth/middleware/auth.js';
import { signJwt } from '../../auth/auth/jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { mcpServingMode, mcpTransportStateForTests, runSessionlessAdapter } from '../../../composition/mcp/server.js';
import { McpServer } from '@modelcontextprotocol/server';
import { EventEmitter } from 'node:events';
import { Prisma } from '../../../generated/prisma/index.js';
import { bindRequestId } from '../../../shared/lib/requestContext.js';
import { sessionlessFaultFields, sessionlessFaultKind, sourceFrame } from '../../../composition/mcp/sessionlessFault.js';
import type { Request, Response } from 'express';

let server: Server;
let baseUrl: string;
const savedMode = process.env.MCP_SERVING_MODE;

beforeAll(async () => {
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await closeServerIfStarted(server);
});

let appA: { id: string; urn: string };
let appB: { id: string; urn: string };
let user: { id: string };

const mintKey = async (issuedVia: string) =>
  (await mintUserApiKey(db, { userId: user.id, label: 'test', createdBy: user.id, issuedVia })).rawKey;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'sl-org', urn: `sl-${suffix}.com` } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: `${org.urn}:app-a` } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: `${org.urn}:app-b` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 26051, githubUsername: `sl-${suffix}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  // Two Apps, so App scope is ambiguous without a selection and a carried selection is observable.
  await db.appMember.create({ data: { appId: appA.id, userId: user.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: appB.id, userId: user.id, role: 'owner' } });
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE;
  else process.env.MCP_SERVING_MODE = savedMode;
});

const sessionless = () => { process.env.MCP_SERVING_MODE = 'sessionless'; };

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw-2025', version: '1' } },
};
const rpc = (method: string, params?: unknown, id = 2) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const call = (name: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name, arguments: args }, 7);

async function post(body: unknown, opts: { key?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}), ...opts.headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // An SSE-framed answer carries the JSON-RPC message on its data line.
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, requestIdHeader: res.headers.get('x-request-id'), sessionHeader: res.headers.get('mcp-session-id'), wwwAuthenticate: res.headers.get('www-authenticate'), text, json };
}

describe('#2605 MCP_SERVING_MODE', () => {
  it('is sessionless only for the exact value; every other value, and unset, is sessionful', () => {
    for (const value of [undefined, '', 'sessionful', 'Sessionless', 'SESSIONLESS', ' sessionless', 'true', '1', 'stateless']) {
      if (value === undefined) delete process.env.MCP_SERVING_MODE; else process.env.MCP_SERVING_MODE = value;
      expect(mcpServingMode(), String(value)).toBe('sessionful');
    }
    process.env.MCP_SERVING_MODE = 'sessionless';
    expect(mcpServingMode()).toBe('sessionless');
  });

  it('unset, a connection is still opened with a session id and held (the live path is untouched)', async () => {
    delete process.env.MCP_SERVING_MODE;
    const key = await mintKey('portal');
    const init = await post(initializeBody, { key });
    expect(init.status).toBe(200);
    expect(init.sessionHeader).toBeTruthy();
    expect(mcpTransportStateForTests().sessionIds).toContain(init.sessionHeader);
    // And a request with no session id that is not an initialize is still refused there, with the SDK's 400: what a
    // client connected in sessionless mode meets if the mode is turned back off (a known limit).
    const stray = await post(rpc('tools/list'), { key });
    expect(stray.status).toBe(400);
    expect(stray.json?.error?.message).toMatch(/not initialized/i);
  });
});

describe('#2605 sessionless serving', () => {
  it('serves a 2025-era client with no session id, and holds nothing afterwards', async () => {
    sessionless();
    const key = await mintKey('portal');
    const before = mcpTransportStateForTests();

    const init = await post(initializeBody, { key });
    expect(init.status).toBe(200);
    expect(init.sessionHeader).toBeNull();
    expect(init.json.result.protocolVersion).toBe('2025-06-18');
    expect(init.json.result.serverInfo.name).toBe('hadron');

    const headers = { 'mcp-protocol-version': '2025-06-18' };
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { key, headers })).status).toBe(202);

    const list = await post(rpc('tools/list'), { key, headers });
    expect(list.status).toBe(200);
    expect(list.sessionHeader).toBeNull();
    const names: string[] = list.json.result.tools.map((t: { name: string }) => t.name);
    expect(names.length).toBeGreaterThan(50);
    expect(names).toContain('hadron_list_memories');

    const called = await post(call('hadron_list_memories'), { key, headers });
    expect(called.status).toBe(200);
    expect(called.json.result.content[0].text).toContain('no active App');

    // No connection, reservation or per-connection entry was created by any of it.
    expect(mcpTransportStateForTests()).toEqual(before);
  });

  it('ignores a session id the client still sends, and echoes none', async () => {
    sessionless();
    const key = await mintKey('portal');
    const list = await post(rpc('tools/list'), { key, headers: { 'mcp-session-id': '11111111-2222-3333-4444-555555555555' } });
    expect(list.status).toBe(200);
    expect(list.sessionHeader).toBeNull();
    expect(list.json.result.tools.length).toBeGreaterThan(50);
  });

  it('answers GET and DELETE 405 with Allow: POST, the same with or without a credential', async () => {
    sessionless();
    const key = await mintKey('portal');
    for (const method of ['GET', 'DELETE']) {
      const answers = [];
      for (const authorization of [`Bearer ${key}`, undefined]) {
        const res = await fetch(`${baseUrl}/mcp`, {
          method,
          headers: { accept: 'text/event-stream', 'mcp-session-id': 'x', ...(authorization ? { authorization } : {}) },
        });
        answers.push({ status: res.status, allow: res.headers.get('allow'), body: await res.text() });
      }
      expect(answers[0], method).toEqual({ status: 405, allow: 'POST', body: JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }) });
      expect(answers[1], method).toEqual(answers[0]);
    }
  });

  it('refuses a request with no credential exactly as a connection being opened is refused', async () => {
    const sessionfulAnswer = await post(initializeBody);
    sessionless();
    for (const body of [initializeBody, rpc('tools/list'), call('hadron_list_memories')]) {
      const answer = await post(body);
      expect(answer.status).toBe(sessionfulAnswer.status);
      expect(answer.status).toBe(401);
      expect(answer.wwwAuthenticate).toBe(sessionfulAnswer.wwwAuthenticate);
      expect(answer.text).toBe(sessionfulAnswer.text);
    }
  });

  it('refuses an OAuth credential whose grant cannot reach MCP exactly as the sessionful path does', async () => {
    // Only a scope the server does not support fails the MCP surface (#1303); the cast is how a stored unknown scope looks.
    const key = (await mintUserApiKey(db, { userId: user.id, label: 'scoped', createdBy: user.id, issuedVia: 'test', oauthScopes: ['mcp', 'telepathy'] as unknown as OAuthScope[] })).rawKey;
    const sessionfulAnswer = await post(initializeBody, { key });
    expect(sessionfulAnswer.status).toBe(403);
    sessionless();
    for (const body of [initializeBody, rpc('tools/list'), call('hadron_list_memories')]) {
      const answer = await post(body, { key });
      expect(answer.status).toBe(403);
      expect(answer.wwwAuthenticate).toBe('Bearer error="insufficient_scope", scope="mcp"');
      expect(answer.text).toBe(sessionfulAnswer.text);
    }
  });

  it('refuses an impersonation credential exactly as the sessionful path does, and writes nothing', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'sl-imp', urn: `sl-imp-${generateId()}` } });
    const admin = await db.user.create({ data: { handle: `sl-admin-${generateId().slice(-6)}`, roles: ['ADMIN'] } });
    await db.orgMember.createMany({ data: [
      { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
      { organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' },
    ] });
    const adminToken = await signJwt({ sub: admin.id, roles: ['ADMIN'] });
    const started = await fetch(`${baseUrl}/graphql`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ query: `mutation { startImpersonation(orgRef:"${org.id}", userRef:"${user.id}") { token } }` }),
    });
    const token: string = ((await started.json()) as any).data.startImpersonation.token;
    expect(token).toBeTruthy();

    const sessionfulAnswer = await post(initializeBody, { key: token });
    expect(sessionfulAnswer.status).toBe(401);
    sessionless();
    const selections = await db.mcpSessionState.count();
    for (const body of [initializeBody, rpc('tools/list'), call('hadron_set_active_app', { app: appA.urn })]) {
      const answer = await post(body, { key: token });
      expect(answer.status).toBe(401);
      expect(answer.text).toBe(sessionfulAnswer.text);
    }
    expect(await db.mcpSessionState.count()).toBe(selections);
  });

  it('refuses a garbage or revoked credential on the very next request', async () => {
    sessionless();
    const key = await mintKey('portal');
    expect((await post(rpc('tools/list'), { key })).status).toBe(200);
    await db.userApiKey.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } });
    expect((await post(rpc('tools/list'), { key })).status).toBe(401);
    expect((await post(call('hadron_list_memories'), { key })).status).toBe(401);
    expect((await post(rpc('tools/list'), { key: 'hdr_user_' + 'f'.repeat(64) })).status).toBe(401);
  });

  it('answers 503 when the database fails after authentication, rather than leaving the request unanswered', async () => {
    sessionless();
    const key = await mintKey('portal');
    // The user's App resolution is the first database read after the credential that does not swallow a failure.
    const failing = vi.spyOn(db.appMember, 'findMany').mockRejectedValue(new Prisma.PrismaClientInitializationError('simulated database failure', '6.0.0', 'P1001'));
    try {
      const res = await post(rpc('tools/list'), { key });
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ error: 'Authentication temporarily unavailable' });
    } finally {
      failing.mockRestore();
    }
  }, 15_000);

  it('carries a selection between requests through the stored selection of an OAuth client', async () => {
    sessionless();
    const key = await mintKey('oauth:dcr_desktop');
    const set = await post(call('hadron_set_active_app', { app: appA.urn }), { key });
    expect(set.json.result.content[0].text).toContain('Active App set to');
    const next = await post(call('hadron_list_memories'), { key });
    expect(next.json.result.content[0].text).toContain(appA.urn);
  });

  it('a caller with no stored-selection key starts every request with no selection (until a session carries it)', async () => {
    sessionless();
    const key = await mintKey('portal');
    const set = await post(call('hadron_set_active_app', { app: appA.urn }), { key });
    expect(set.json.result.content[0].text).toContain('Active App set to');
    const next = await post(call('hadron_list_memories'), { key });
    expect(next.json.result.content[0].text).toContain('no active App');
  });

  // KNOWN LIMIT, still true for a call that names NO session (#5857 lifts it for one that does; see
  // server.namedSession5857.test.ts). Two chats in one connector present the same credential, so they share one stored
  // selection, and here it is read on EVERY request: chat 1's next call lands in the App chat 2 picked, with no warning.
  // Sessionful serving reads it only when a connection is opened. A chat that names its session is not affected.
  it('KNOWN LIMIT (no session named): two chats on one OAuth client move each other\'s selection, request by request', async () => {
    sessionless();
    const connector = await mintKey('oauth:dcr_claude_ai');
    await post(call('hadron_set_active_app', { app: appA.urn }), { key: connector }); // chat 1
    await post(call('hadron_set_active_app', { app: appB.urn }), { key: connector }); // chat 2
    const chat1Next = await post(call('hadron_list_memories'), { key: connector });
    expect(chat1Next.json.result.content[0].text).toContain(appB.urn);
    expect(chat1Next.json.result.content[0].text).not.toContain(appA.urn);
  });

  // cor:aut:020:02, cor:agt:020:03, cor:acl:010:04: the header narrows a pure App key, so DROPPING it would widen the key.
  // #5857 (H1) honours it: a session it names that is not one of the caller's open sessions is refused per tool call
  // (`[session_not_bound]`, the pins are in server.namedSession5857.test.ts), never dropped.
  describe('X-Hadron-Session is honoured, never dropped (#5857)', () => {
    const HEADER = { 'x-hadron-session': 'a-session-id' };

    it('a user credential naming a session that is not its own gets [session_not_bound] from every tool call, and the same request without it is served', async () => {
      sessionless();
      const key = await mintKey('portal');
      const refused = await post(call('hadron_list_memories'), { key, headers: HEADER });
      expect(refused.status).toBe(200);
      expect(refused.json.result.isError).toBe(true);
      expect(refused.json.result.content[0].text).toMatch(/^\[session_not_bound\]/);
      expect((await post(call('hadron_list_memories'), { key })).json.result.isError).not.toBe(true);
    });

    it('a pure App key naming a session that is not its App\'s gets [session_not_bound] too, so a narrowing it asked for is never bypassed', async () => {
      sessionless();
      const org = await db.organization.findFirstOrThrow();
      const { rawKey } = await createDbAppWithKey(db, `slkey-${generateId().slice(-6)}`, org.id);
      const refused = await post(call('hadron_list_memories'), { key: rawKey, headers: HEADER });
      expect(refused.json.result.content[0].text).toMatch(/^\[session_not_bound\]/);
      // A request that is not a tool call reads no selection, so it is served.
      for (const body of [initializeBody, rpc('tools/list')]) expect((await post(body, { key: rawKey, headers: HEADER })).status).toBe(200);
    });

    it('answers a request with no credential the way it always does, header or not (authentication comes first)', async () => {
      sessionless();
      const without = await post(rpc('tools/list'));
      const withHeader = await post(rpc('tools/list'), { headers: HEADER });
      expect(withHeader.status).toBe(401);
      expect(withHeader.text).toBe(without.text);
    });

    it('does not refuse an empty header', async () => {
      sessionless();
      const key = await mintKey('portal');
      expect((await post(rpc('tools/list'), { key, headers: { 'x-hadron-session': '' } })).status).toBe(200);
    });
  });

  it('refuses subscriptions/listen with a typed error instead of holding the request open', async () => {
    sessionless();
    const key = await mintKey('portal');
    const listen = { jsonrpc: '2.0', id: 9, method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true } } };
    for (const [body, id] of [[listen, 9], [[rpc('tools/list'), listen], null]] as const) {
      const answer = await Promise.race([
        post(body, { key }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('listen held the request open')), 5_000)),
      ]);
      expect(answer.status).toBe(400);
      expect(answer.json.error.data.code).toBe('SUBSCRIPTIONS_LISTEN_UNSUPPORTED');
      expect(answer.json.id).toBe(id);
    }
  });

  it('answers a picker with the list relay, never a hang, for a client that declares elicitation', async () => {
    sessionless();
    const key = await mintKey('portal');
    const orgId = (await db.organization.findFirstOrThrow()).id;
    for (const n of [1, 2]) {
      await db.memory.create({ data: { id: generateId(), name: `pick-${n}`, urn: `sl-pick-${generateId().slice(-6)}:m${n}`, class: 'knowledge', organizationId: orgId } as never });
    }
    const client = new Client({ name: 'elicit-client', version: '1' }, { capabilities: { elicitation: { form: {} } } } as never);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } });
    try {
      await client.connect(transport);
      const result = await Promise.race([
        client.callTool({ name: 'hadron_run_task', arguments: { task: 'anything' } }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the picker hung')), 8_000)),
      ]);
      expect(JSON.stringify(result.content)).toContain('Pass a `memory` hint');
      expect(JSON.stringify(result.content)).toContain('pick-1');
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 15_000);

  it('hadron_set_active_* says "this request only" to a caller with no stored selection, and not to one that has it', async () => {
    sessionless();
    const noKey = await mintKey('portal');
    const org = await db.organization.findFirstOrThrow();
    const bare = await post(call('hadron_set_active_app', { app: appA.urn }), { key: noKey });
    expect(bare.json.result.content[0].text).toContain('applies to this request only');
    const bareOrg = await post(call('hadron_set_active_org', { org: org.urn }), { key: noKey });
    expect(bareOrg.json.result.content[0].text).toContain('Active organization set to');
    expect(bareOrg.json.result.content[0].text).toContain('applies to this request only');
    const stored = await post(call('hadron_set_active_app', { app: appA.urn }), { key: await mintKey('oauth:dcr_note') });
    expect(stored.json.result.content[0].text).not.toContain('this request only');
  });

  it('answers an unknown tool with a JSON-RPC error and a bad argument with an error result', async () => {
    sessionless();
    const key = await mintKey('portal');
    const unknown = await post(call('no_such_tool'), { key });
    expect(unknown.json.error.code).toBe(-32602);
    const bad = await post(call('hadron_get_node', { urn: 42 }), { key });
    expect(bad.json.result.isError).toBe(true);
  });

  for (const [label, options, negotiated] of [
    ['its default, the 2025 handshake', undefined, '2025-11-25'],
    ['auto negotiation', { versionNegotiation: { mode: 'auto' } }, '2026-07-28'],
    ['a pin to 2026-07-28', { versionNegotiation: { mode: { pin: '2026-07-28' } } }, '2026-07-28'],
  ] as const) {
    it(`serves the SDK client using ${label} from the same endpoint`, async () => {
      sessionless();
      const key = await mintKey('portal');
      // The registry is process-wide and the sessionful control above left its connection in it: compare, not empty.
      const before = mcpTransportStateForTests().sessionIds;
      const client = new Client({ name: 'sdk-client', version: '1' }, options as never);
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } });
      try {
        await client.connect(transport);
        expect(transport.sessionId).toBeUndefined();
        expect(client.getNegotiatedProtocolVersion()).toBe(negotiated);
        expect((await client.listTools()).tools.length).toBeGreaterThan(50);
        const result = await client.callTool({ name: 'hadron_list_memories', arguments: {} });
        expect(JSON.stringify(result.content)).toContain('no active App');
      } finally {
        await client.close().catch(() => undefined);
      }
      expect(mcpTransportStateForTests().sessionIds).toEqual(before);
    });
  }
});


// ── #5480: review follow-ups to the sessionless slice ────────────────────────────────────────────────────────────────
const SENTINEL = 'SENTINEL-5480-do-not-log';

/** Every console line written while `fn` runs, as one string per call, plus the structured payloads. */
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[]; payloads: Array<Record<string, any>> }> {
  const lines: string[] = [];
  const payloads: Array<Record<string, any>> = [];
  const sink = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v)))).join(' '));
    for (const a of args) if (a && typeof a === 'object' && !(a instanceof Error)) payloads.push(a as Record<string, any>);
  };
  const spies = (['error', 'warn', 'log', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(sink));
  try { return { result: await fn(), lines, payloads }; } finally { spies.forEach((x) => x.mockRestore()); }
}
const eventPayload = (payloads: Array<Record<string, any>>, event: string) => payloads.find((p) => p.event === event);

/** An error whose message and stack text carry the sentinel; its own top frame is in this file. */
function sentinelError(ctor: ErrorConstructor = TypeError): Error {
  const e = new ctor(`${SENTINEL} message`);
  e.stack = `${e.name}: ${SENTINEL} message\n    at SentinelFn (/not/our/source/${SENTINEL}.js:1:1)\n${(e.stack ?? '').split('\n').slice(1).join('\n')}`;
  return e;
}

/** A response double: records what the adapter and the catch do to it. */
function fakeRes(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const res: any = Object.assign(new EventEmitter(), {
    headersSent: false, writableEnded: false, destroyed: false, locals: {}, calls,
    writeHead: () => { calls.push('writeHead'); return res; },
    end: () => { calls.push('end'); },
    destroy: () => { calls.push('destroy'); },
    status: (n: number) => { calls.push(`status:${n}`); return res; },
    json: (b: unknown) => { calls.push(`json:${JSON.stringify(b)}`); return res; },
  }, over);
  return res as Response & { calls: string[] };
}
const inRequest = <T>(requestId: string, fn: () => Promise<T>) =>
  new Promise<T>((resolve, reject) => bindRequestId({} as Request, { locals: { requestId } } as unknown as Response, () => { fn().then(resolve, reject); }));

describe('#5480 item 1: a redacted fingerprint in the sessionless error logs (cor:api:260:01)', () => {
  const FRAME = /^src\/modules\/platform\/mcp\/server\.sessionless2605\.test\.ts:\d+/;

  it('handler error: name, frame and the response\'s request id, and no sentinel anywhere', async () => {
    sessionless();
    const key = await mintKey('portal');
    const failing = vi.spyOn(McpServer.prototype, 'connect').mockRejectedValue(sentinelError());
    try {
      const { result, lines, payloads } = await captureLogs(() => post(rpc('tools/list'), { key, headers: { 'x-sentinel': SENTINEL } }));
      expect(result.status).toBe(500);
      const line = eventPayload(payloads, 'mcp_sessionless_handler_error');
      expect(line).toBeDefined();
      expect(line!.name).toBe('TypeError');
      expect(line!.frame).toMatch(FRAME);
      expect(result.requestIdHeader).toBeTruthy();
      expect(line!.requestId).toBe(result.requestIdHeader);
      expect(Object.keys(line!).sort()).toEqual(['event', 'frame', 'name', 'requestId']);
      expect(lines.join('\n')).not.toContain(SENTINEL);
    } finally { failing.mockRestore(); }
  });

  it('adapter error (the SDK callback): name, frame and the request id set inside the callback', async () => {
    const req: any = { method: 'POST', auth: undefined, get headers(): never { throw sentinelError(); } };
    const { lines, payloads } = await captureLogs(() => inRequest('rid-adapter-error', () => runSessionlessAdapter(req, fakeRes())));
    const line = eventPayload(payloads, 'mcp_sessionless_adapter_error');
    expect(line).toBeDefined();
    expect(line!.frame).toMatch(FRAME);
    expect(line!.requestId).toBe('rid-adapter-error');
    expect(Object.keys(line!).sort()).toEqual(['event', 'frame', 'name', 'requestId']);
    expect(lines.join('\n')).not.toContain(SENTINEL);
  });

  it('adapter threw (the catch): name, frame and request id, and no sentinel', async () => {
    const res = fakeRes({ on: () => { throw sentinelError(); } });
    const { lines, payloads } = await captureLogs(() => inRequest('rid-adapter-threw', () => runSessionlessAdapter({ method: 'POST', headers: {} } as unknown as Request, res)));
    const line = eventPayload(payloads, 'mcp_sessionless_adapter_threw');
    expect(line).toBeDefined();
    expect(line!.frame).toMatch(FRAME);
    expect(line!.requestId).toBe('rid-adapter-threw');
    expect(Object.keys(line!).sort()).toEqual(['event', 'frame', 'name', 'requestId']);
    expect(lines.join('\n')).not.toContain(SENTINEL);
  });

  it('refusal pin: a request whose body and headers carry a sentinel is in no log line of the request', async () => {
    sessionless();
    const key = await mintKey('portal');
    const failing = vi.spyOn(McpServer.prototype, 'connect').mockRejectedValue(sentinelError());
    try {
      const { lines } = await captureLogs(() => post(call('hadron_get_node', { urn: SENTINEL }), {
        key, headers: { 'x-hadron-client-id': SENTINEL, cookie: `c=${SENTINEL}`, 'x-sentinel': SENTINEL },
      }));
      const text = lines.join('\n');
      expect(text).toContain('mcp_sessionless_handler_error');
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(key);
      expect(text).not.toContain(user.id);
    } finally { failing.mockRestore(); }
  });
});

describe('#5480 item 2: a bug is not an outage', () => {
  const outageError = () => new Prisma.PrismaClientInitializationError('cannot reach the database', '6.0.0', 'P1001');

  it('a stubbed connection failure logs kind outage and answers the unchanged 503', async () => {
    sessionless();
    const key = await mintKey('portal');
    const failing = vi.spyOn(db.appMember, 'findMany').mockRejectedValue(outageError());
    try {
      const { result, payloads } = await captureLogs(() => post(rpc('tools/list'), { key }));
      expect(result.status).toBe(503);
      expect(result.json).toEqual({ error: 'Authentication temporarily unavailable' });
      expect(eventPayload(payloads, 'mcp_sessionless_prepare_failed')?.kind).toBe('outage');
    } finally { failing.mockRestore(); }
  }, 15_000);

  it('a thrown TypeError logs kind bug and answers 503 with INTERNAL_SERVER_ERROR and the response\'s request id, for tools/call too', async () => {
    sessionless();
    const key = await mintKey('portal');
    const failing = vi.spyOn(db.appMember, 'findMany').mockRejectedValue(new TypeError('x is not a function'));
    try {
      for (const body of [rpc('tools/list'), call('hadron_list_memories')]) {
        const { result, payloads } = await captureLogs(() => post(body, { key }));
        expect(result.status).toBe(503);
        const line = eventPayload(payloads, 'mcp_sessionless_prepare_failed');
        expect(line?.kind).toBe('bug');
        expect(line?.requestId).toBe(result.requestIdHeader);
        expect(result.json.code).toBe('INTERNAL_SERVER_ERROR');
        expect(result.json.requestId).toBe(result.requestIdHeader);
      }
    } finally { failing.mockRestore(); }
  }, 15_000);

  it('a wrapped AuthStoreBusyError on the credential check logs kind outage, and the 503 body is unchanged', async () => {
    sessionless();
    const key = await mintKey('portal');
    const failing = vi.spyOn(db.userApiKey, 'findUnique').mockRejectedValue(new Prisma.PrismaClientKnownRequestError('pool timeout', { code: 'P2024', clientVersion: '6.0.0' }));
    try {
      const { result, payloads } = await captureLogs(() => post(rpc('tools/list'), { key }));
      expect(result.status).toBe(503);
      expect(result.json).toEqual({ error: 'Authentication temporarily unavailable' });
      const line = eventPayload(payloads, 'mcp_sessionless_auth_failed');
      expect(line?.kind).toBe('outage');
    } finally { failing.mockRestore(); }
  }, 15_000);

  it('the adapter\'s -32603 answer carries INTERNAL_SERVER_ERROR and the request id', async () => {
    const res = fakeRes({ on: () => { throw sentinelError(); } });
    await captureLogs(() => inRequest('rid-32603', () => runSessionlessAdapter({ method: 'POST', headers: {} } as unknown as Request, res)));
    const sent = res.calls.find((c) => c.startsWith('json:'))!;
    const body = JSON.parse(sent.slice(5));
    expect(body.error.code).toBe(-32603);
    expect(body.error.data).toEqual({ code: 'INTERNAL_SERVER_ERROR', requestId: 'rid-32603' });
  });
});

describe('#5480 item 3: one JSON-RPC shape for the two refusals', () => {
  const HEADER = { 'x-hadron-session': 'a-session-id' };
  const listen = { jsonrpc: '2.0', id: 9, method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true } } };

  it('the conflicting-names refusal echoes a single request\'s id, and answers null for any batch', async () => {
    sessionless();
    const key = await mintKey('portal');
    const single = await post(call('hadron_list_memories', { session: 'other-name' }), { key, headers: HEADER });
    expect(single.status).toBe(400);
    expect(single.json.error.data.code).toBe('SESSION_NAME_CONFLICT');
    expect(single.json.id).toBe(7);
    const batch = await post([call('hadron_list_memories', { session: 'x' }), call('hadron_list_memories', { session: 'y' })], { key });
    expect(batch.status).toBe(400);
    expect(Array.isArray(batch.json)).toBe(false);
    expect(batch.json.id).toBeNull();
  });

  it('a batch containing subscriptions/listen is refused whole with id null and runs none of its requests; a single listen still echoes its id', async () => {
    sessionless();
    const key = await mintKey('oauth:dcr_batch');
    const refused = await post([call('hadron_set_active_app', { app: appA.urn }), listen], { key });
    expect(refused.status).toBe(400);
    expect(refused.json.error.data.code).toBe('SUBSCRIPTIONS_LISTEN_UNSUPPORTED');
    expect(refused.json.id).toBeNull();
    expect((await post(call('hadron_list_memories'), { key })).json.result.content[0].text).toContain('no active App');
    expect((await post(listen, { key })).json.id).toBe(9);
  });
});

describe('#5480 item 4: pins of behaviour that exists', () => {
  it('a. stored selections: a caller with X-Hadron-Client-Id sets an App on one request and the next restores it', async () => {
    sessionless();
    const key = await mintKey('portal');
    const headers = { 'x-hadron-client-id': 'client-5480-a' };
    await post(call('hadron_set_active_app', { app: appA.urn }), { key, headers });
    expect((await post(call('hadron_list_memories'), { key, headers })).json.result.content[0].text).toContain(appA.urn);
  });

  it('b. the active organization is request-only for a caller with no stored selection', async () => {
    sessionless();
    const key = await mintKey('portal');
    const second = await db.organization.create({ data: { id: generateId(), name: 'sl-org2', urn: `sl2-${generateId().slice(-8)}.com` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: second.id, userId: user.id, role: 'CONTRIBUTOR' } });
    const membership = await db.orgMember.findFirstOrThrow({ where: { userId: user.id, organizationId: { not: second.id } }, include: { organization: true } });
    const org = membership.organization;
    const set = await post(call('hadron_set_active_org', { org: org.urn }), { key });
    expect(set.json.result.content[0].text).toContain('Active organization set to');
    const info = await post(call('hadron_server_info'), { key });
    expect(info.json.result.content[0].text).toContain('active organization: unresolved');
  });

  it('c. lock and unlock answer "No active MCP session." in sessionless mode', async () => {
    sessionless();
    const key = await mintKey('portal');
    for (const name of ['hadron_unlock_memory', 'hadron_lock_memory']) {
      const out = await post(call(name, { memoryUrn: 'x:y', passphrase: 'p' }), { key });
      expect(JSON.stringify(out.json.result?.content ?? out.json)).toContain('No active MCP session.');
    }
  });

  it('d. the 503 path answers for tools/call as it does for tools/list', async () => {
    sessionless();
    const key = await mintKey('portal');
    const failing = vi.spyOn(db.appMember, 'findMany').mockRejectedValue(new Error('simulated database failure'));
    try {
      expect((await post(call('hadron_list_memories'), { key })).status).toBe(503);
    } finally { failing.mockRestore(); }
  }, 15_000);

  it('e/8. the adapter catch answers 500 only while the response is open, and destroys it once headers went or it ended', async () => {
    const throwing = { on: () => { throw sentinelError(); } };
    const req = { method: 'POST', headers: {} } as unknown as Request;
    const before = fakeRes(throwing);
    await captureLogs(() => runSessionlessAdapter(req, before));
    expect(before.calls.some((c) => c.startsWith('status:500'))).toBe(true);
    expect(before.calls).not.toContain('destroy');

    const after = fakeRes({ ...throwing, headersSent: true });
    await captureLogs(() => runSessionlessAdapter(req, after));
    expect(after.calls).toContain('destroy');
    expect(after.calls.some((c) => c.startsWith('status:'))).toBe(false);

    // Ended with no header flag set: a write now would throw again, out of the catch.
    const ended = fakeRes({ ...throwing, writableEnded: true });
    await captureLogs(() => runSessionlessAdapter(req, ended));
    expect(ended.calls).toContain('destroy');
    expect(ended.calls.some((c) => c.startsWith('status:'))).toBe(false);
  });
});

describe('#5480 item 6: tool text for a request-only selection', () => {
  it('hadron_set_active_org and hadron_set_active_scope drop "stored for this client" when the selection is request-only, and keep it with a client key', async () => {
    sessionless();
    const org = await db.organization.findFirstOrThrow();
    const scope = await db.scope.create({ data: { name: 'sl-scope', organizationId: org.id, createdBy: user.id } });
    const noKey = await mintKey('portal');
    const withKey = await mintKey('oauth:dcr_text');
    for (const [tool, args] of [['hadron_set_active_org', { org: org.urn }], ['hadron_set_active_scope', { scope: scope.id }]] as const) {
      const bare = (await post(call(tool, args), { key: noKey })).json.result.content[0].text as string;
      expect(bare, tool).toContain('this request only');
      expect(bare, tool).not.toContain('stored for this client');
      expect(bare, tool).toMatch(/for this request\./);
      const stored = (await post(call(tool, args), { key: withKey })).json.result.content[0].text as string;
      expect(stored, tool).toContain('stored for this client');
      expect(stored, tool).not.toContain('this request only');
    }
  });
});


describe('#5480 fix head: provenance of the fingerprint (blind P1, SEC10 P3), and the destroyed-response catch (blind P2)', () => {
  const FRAME = /^src\/modules\/platform\/mcp\/server\.sessionless2605\.test\.ts:\d+/;

  it('a message line shaped like an in-checkout frame is never logged as the frame', () => {
    const forged = new TypeError(`${SENTINEL}\n    at evil (${process.cwd()}/src/mcp/${SENTINEL}.ts:1:1)`);
    const frame = sourceFrame(forged);
    expect(frame).toMatch(FRAME);
    expect(frame).not.toContain(SENTINEL);
    expect(JSON.stringify(sessionlessFaultFields(forged))).not.toContain(SENTINEL);
  });

  it('a stack formatted before the message was trimmed yields no frame, and a name that carries the forged line cannot place one', () => {
    const stale = new TypeError(`${SENTINEL}\n    at evil (${process.cwd()}/src/mcp/${SENTINEL}.ts:1:1)`);
    void stale.stack; // format the stack with the full message first
    stale.message = SENTINEL.slice(0, 13);
    expect(sourceFrame(stale)).toBeUndefined();
    expect(JSON.stringify(sessionlessFaultFields(stale))).not.toContain(SENTINEL);

    const named = new TypeError('m');
    named.stack = `${SENTINEL}\n    at evil (${process.cwd()}/src/mcp/${SENTINEL}.ts:1:1): m\n    at real (${process.cwd()}/src/mcp/x.ts:1:1)`;
    expect(sourceFrame(named)).toBeUndefined();
    expect(JSON.stringify(sessionlessFaultFields(named))).not.toContain(SENTINEL);
  });

  it('a stack the message cannot be located in yields no frame', () => {
    const e = new TypeError('real message');
    e.stack = `TypeError: something else entirely\n    at f (${process.cwd()}/src/mcp/x.ts:1:1)`;
    expect(sourceFrame(e)).toBeUndefined();
  });

  it('a custom error name is not logged: the class\'s own name is', () => {
    const e = new TypeError('m');
    e.name = `${SENTINEL} custom name`;
    expect(sessionlessFaultFields(e).name).toBe('TypeError');
    expect(JSON.stringify(sessionlessFaultFields(e))).not.toContain(SENTINEL);
  });

  it('only the transaction-did-not-start arm of P2028 is an outage', () => {
    const mk = (message: string) => new Prisma.PrismaClientKnownRequestError(message, { code: 'P2028', clientVersion: '6.0.0' });
    expect(sessionlessFaultKind(mk('Unable to start a transaction in the given time.'))).toBe('outage');
    expect(sessionlessFaultKind(mk('Transaction API error: Transaction already closed.'))).toBe('bug');
  });

  it('a destroyed response is not written to, and a fallback write that throws is contained', async () => {
    const req = { method: 'POST', headers: {} } as unknown as Request;
    const throwing = { on: () => { throw sentinelError(); } };
    const destroyed = fakeRes({ ...throwing, destroyed: true });
    await captureLogs(() => runSessionlessAdapter(req, destroyed));
    expect(destroyed.calls.some((c) => c.startsWith('status:'))).toBe(false);
    expect(destroyed.calls).toContain('destroy');

    const failingWrite = fakeRes({ ...throwing, json: () => { throw new Error('write after end'); } });
    await captureLogs(async () => { await expect(runSessionlessAdapter(req, failingWrite)).resolves.toBeUndefined(); });
    expect(failingWrite.calls).toContain('destroy');
  });
});
