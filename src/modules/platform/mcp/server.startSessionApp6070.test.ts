/**
 * #6070 — `hadron_start_session` takes an optional `app` (cor:acl:020:01 step 0, "a reference in the call outranks
 * connection state"), so a user key that reaches several Apps can open a session over sessionless `/mcp`, where a
 * `hadron_set_active_app` with no session lasts only for its own request.
 *
 * Over the real HTTP boundary, sessionless unless a describe says otherwise. One describe per gate item:
 *   (a) the named App is admitted only through the participation gate, as the caller stands NOW; a non-member gets
 *       exactly what a nonexistent App gets;
 *   (b) the argument outranks a stored or request-local selection naming another App, with no refusal;
 *   (c) on an App key, an argument naming another App is refused;
 *   (d) an argument that disagrees with another reference in the request is refused, naming both;
 *   end to end: QA's three steps (#6070 "Observed") with the argument give a session that carries the App;
 *   GraphQL parity: `startSession(appRef)` answers the same as the MCP argument on the same credential.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../test/appWithKey.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { SHAPE_HADRON_START_SESSION } from '../../../composition/mcp/toolShapes.js';

let server: Server;
let baseUrl: string;
const savedMode = process.env.MCP_SERVING_MODE;

beforeAll(async () => {
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
afterEach(() => {
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE;
  else process.env.MCP_SERVING_MODE = savedMode;
});

let org: { id: string; urn: string };
let otherOrg: { id: string; urn: string };
let appA: { id: string; urn: string };
let appB: { id: string; urn: string };
/** An App in an organization the user is no member of: it exists, and the user cannot reach it. */
let appC: { id: string; urn: string };
let user: { id: string };

const sessionless = () => { process.env.MCP_SERVING_MODE = 'sessionless'; };
const mintKey = async (userId = user.id) =>
  (await mintUserApiKey(db, { userId, label: 'test', createdBy: userId, issuedVia: 'portal' })).rawKey;
const call = (name: string, args: Record<string, unknown> = {}, id = 7) =>
  ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const start = (args: Record<string, unknown> = {}) => call('hadron_start_session', { description: 'x', type: 'DEVELOPER', ...args });

async function post(body: unknown, opts: { key?: string; headers?: Record<string, string>; path?: string } = {}) {
  const res = await fetch(`${baseUrl}${opts.path ?? '/mcp'}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}), ...opts.headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}
const resultText = (result: any): string => result?.content?.map((c: { text: string }) => c.text).join('\n') ?? '';
const toolText = (r: { json: any }): string => resultText(r.json?.result);
const isToolError = (r: { json: any }): boolean => r.json?.result?.isError === true;
const startedId = (text: string): string | null => /Session started: (\S+)/.exec(text)?.[1] ?? null;
const sessionCount = () => db.session.count();

/** A sessionful connection: initialize, then the transport's session id rides every later request. */
async function openSessionful(key: string): Promise<(body: unknown) => ReturnType<typeof post>> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pin-6070', version: '1' } },
    }),
  });
  await res.text();
  const sid = res.headers.get('mcp-session-id');
  if (!sid) throw new Error('no mcp-session-id');
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { key, headers: { 'mcp-session-id': sid } });
  return (body: unknown) => post(body, { key, headers: { 'mcp-session-id': sid } });
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  org = await db.organization.create({ data: { id: generateId(), name: 'sa-org', urn: `sa-${suffix}.com` } });
  otherOrg = await db.organization.create({ data: { id: generateId(), name: 'sa-other', urn: `sa-other-${suffix}.com` } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: `${org.urn}:app-a` } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: `${org.urn}:app-b` } });
  appC = await db.app.create({ data: { id: generateId(), organizationId: otherOrg.id, name: 'App C', urn: `${otherOrg.urn}:app-c` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 60701, githubUsername: `sa-${suffix}`, roles: ['READER'] } });
  // Two Apps through App membership only (no org role), so removing a membership takes the App out of reach.
  await db.appMember.create({ data: { appId: appA.id, userId: user.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: appB.id, userId: user.id, role: 'owner' } });
});

describe('#6070 contract: the MCP door takes `app`', () => {
  it('SHAPE_HADRON_START_SESSION has an optional `app` field (the same name hadron_set_active_app and hadron_whoami take)', () => {
    expect(Object.keys(SHAPE_HADRON_START_SESSION)).toContain('app');
    expect(SHAPE_HADRON_START_SESSION.app.isOptional()).toBe(true);
  });
});

describe('#6070 (a): the named App is admitted only through the participation gate, as the caller stands now', () => {
  it('a non-member naming an existing App gets exactly what a nonexistent App gets, and nothing is written', async () => {
    sessionless();
    const key = await mintKey();
    const foreign = await post(start({ app: appC.urn }), { key });
    const missing = await post(start({ app: `${org.urn}:no-such-app` }), { key });
    const foreignById = await post(start({ app: appC.id }), { key });
    const missingById = await post(start({ app: generateId() }), { key });
    expect(isToolError(foreign)).toBe(true);
    expect(toolText(foreign)).toBe('Error: App not found.');
    expect(toolText(missing)).toBe(toolText(foreign));
    expect(toolText(foreignById)).toBe(toolText(foreign));
    expect(toolText(missingById)).toBe(toolText(foreign));
    expect(await sessionCount()).toBe(0);
  });

  it('a stored selection naming the same App is not evidence: a caller who has since left it is refused', async () => {
    sessionless();
    const key = await mintKey();
    const client = { 'x-hadron-client-id': 'chat-host-a' };
    expect(isToolError(await post(call('hadron_set_active_app', { app: appA.urn }), { key, headers: client }))).toBe(false);
    await db.appMember.delete({ where: { appId_userId: { appId: appA.id, userId: user.id } } });
    const r = await post(start({ app: appA.urn }), { key, headers: client });
    expect(isToolError(r)).toBe(true);
    expect(toolText(r)).toBe('Error: App not found.');
    expect(await sessionCount()).toBe(0);
  });
});

describe('#6070 (b): the argument outranks a selection naming another App, with no refusal', () => {
  it('a stored selection (client id) naming App B: the session is started in App A', async () => {
    sessionless();
    const key = await mintKey();
    const client = { 'x-hadron-client-id': 'chat-host-b' };
    await post(call('hadron_set_active_app', { app: appB.urn }), { key, headers: client });
    const r = await post(start({ app: appA.urn }), { key, headers: client });
    expect(isToolError(r)).toBe(false);
    const id = startedId(toolText(r));
    expect((await db.session.findUniqueOrThrow({ where: { id: id! } })).appId).toBe(appA.id);
  });

  it('a request-local selection naming App B in the same batch: the session is started in App A', async () => {
    sessionless();
    const key = await mintKey();
    const r = await post([call('hadron_set_active_app', { app: appB.urn }, 1), start({ app: appA.id })], { key });
    const results: any[] = Array.isArray(r.json) ? r.json : [r.json];
    const started = results.find((m) => m?.id === 7);
    expect(started?.result?.isError).not.toBe(true);
    const id = startedId(resultText(started?.result));
    expect((await db.session.findUniqueOrThrow({ where: { id: id! } })).appId).toBe(appA.id);
  });

  it('sessionful: the connection\'s selection naming App B yields to the argument', async () => {
    const key = await mintKey();
    const send = await openSessionful(key);
    await send(call('hadron_set_active_app', { app: appB.urn }));
    const r = await send(start({ app: appA.urn }));
    expect(isToolError(r)).toBe(false);
    const id = startedId(toolText(r));
    expect((await db.session.findUniqueOrThrow({ where: { id: id! } })).appId).toBe(appA.id);
  });
});

describe('#6070 (c): on an App key, an argument naming another App is refused', () => {
  it('another App (reachable by the key\'s own org or not) answers the unknown-App refusal and writes nothing; its own App starts', async () => {
    sessionless();
    const { app: keyApp, rawKey } = await createDbAppWithKey(db, 'keyapp', org.id);
    const other = await post(start({ app: appB.urn }), { key: rawKey });
    expect(isToolError(other)).toBe(true);
    expect(toolText(other)).toBe('Error: App not found.');
    const missing = await post(start({ app: generateId() }), { key: rawKey });
    expect(toolText(missing)).toBe(toolText(other));
    expect(await sessionCount()).toBe(0);
    const own = await post(start({ app: keyApp.id }), { key: rawKey });
    expect(isToolError(own)).toBe(false);
    expect((await db.session.findUniqueOrThrow({ where: { id: startedId(toolText(own))! } })).appId).toBe(keyApp.id);
  });
});

describe('#6070 (d): an argument that disagrees with another reference in the request is refused, naming both', () => {
  it('a session named by X-Hadron-Session in App B and app: App A: refused naming both Apps and the session; nothing written', async () => {
    sessionless();
    const key = await mintKey();
    const named = await db.session.create({ data: { id: generateId(), userId: user.id, appId: appB.id, type: 'DEVELOPER', handle: 'quiet-lynx-60' } as never });
    const before = await sessionCount();
    const r = await post(start({ app: appA.urn }), { key, headers: { 'x-hadron-session': 'quiet-lynx-60' } });
    expect(isToolError(r)).toBe(true);
    const text = toolText(r);
    expect(text).toMatch(/^\[session_app_conflict\]/);
    expect(text).toContain(appA.urn);
    expect(text).toContain(appB.urn);
    expect(text).toContain(named.id);
    expect(await sessionCount()).toBe(before);
  });

  it('a named session in the SAME App as the argument does not disagree: the start succeeds in that App', async () => {
    sessionless();
    const key = await mintKey();
    const named = await db.session.create({ data: { id: generateId(), userId: user.id, appId: appA.id, type: 'DEVELOPER' } as never });
    const r = await post(start({ app: appA.urn }), { key, headers: { 'x-hadron-session': named.id } });
    expect(isToolError(r)).toBe(false);
    expect((await db.session.findUniqueOrThrow({ where: { id: startedId(toolText(r))! } })).appId).toBe(appA.id);
  });

  it('the disagreement is judged after the gate: a named session plus an App the caller cannot reach answers the unknown-App refusal', async () => {
    sessionless();
    const key = await mintKey();
    const named = await db.session.create({ data: { id: generateId(), userId: user.id, appId: appB.id, type: 'DEVELOPER' } as never });
    const r = await post(start({ app: appC.urn }), { key, headers: { 'x-hadron-session': named.id } });
    expect(toolText(r)).toBe('Error: App not found.');
    expect(toolText(r)).not.toContain(appC.urn);
  });

  it('a workerRef with app is refused before anything is read (MCP never binds workers, #3082)', async () => {
    sessionless();
    const key = await mintKey();
    const r = await post(start({ app: appA.urn, workerRef: 'Iris' }), { key });
    expect(isToolError(r)).toBe(true);
    expect(toolText(r)).toMatch(/^\[mcp_worker_binding_unsupported\]|MCP_WORKER_BINDING_UNSUPPORTED/i);
    expect(await sessionCount()).toBe(0);
  });
});

describe('#6070 end to end: QA\'s three steps on a two-App user key, with the argument', () => {
  it('set_active_app is request-local; start_session with app gives a session carrying the App; naming it resolves the App', async () => {
    sessionless();
    const key = await mintKey();
    // Step 1: the selection holds only for its own request (the request-only note).
    const set = await post(call('hadron_set_active_app', { app: appA.urn }), { key });
    expect(toolText(set)).toContain('this request');
    // Step 2 without the argument: the typed ambiguity refusal, which now says the argument exists.
    const ambiguous = await post(start(), { key });
    expect(isToolError(ambiguous)).toBe(true);
    expect(toolText(ambiguous)).toMatch(/^\[(multiple_apps_resolved|no_active_app)\]/);
    expect(toolText(ambiguous)).toContain('hadron_start_session also takes `app`');
    expect(await sessionCount()).toBe(0);
    // Step 2 with the argument: a session in App A, with a handle.
    const started = await post(start({ app: appA.urn }), { key });
    expect(isToolError(started)).toBe(false);
    const id = startedId(toolText(started))!;
    const row = await db.session.findUniqueOrThrow({ where: { id } });
    expect(row.appId).toBe(appA.id);
    expect(row.handle).toBeTruthy();
    expect(toolText(started)).toContain(`Handle: ${row.handle}`);
    // Step 3: a later request naming the session (by handle) runs in App A.
    const listed = toolText(await post(call('hadron_list_memories', { session: row.handle }), { key }));
    expect(listed).not.toContain('no active App');
    expect(listed).toContain(appA.urn);
  });
});

describe('#6070 GraphQL/MCP parity: startSession(appRef) is the same door', () => {
  const gql = (key: string, appRef: string) =>
    post({
      query: 'mutation($input: SessionInput!) { startSession(input: $input) { id appId } }',
      variables: { input: { id: generateId(), plan: 'x', appRef } },
    }, { key, path: '/graphql' });

  it('user key: member App starts in it; non-member and nonexistent both APP_NOT_FOUND, on both surfaces', async () => {
    sessionless();
    const key = await mintKey();
    const ok = await gql(key, appA.urn);
    expect(ok.json?.data?.startSession?.appId).toBe(appA.id);
    const foreign = await gql(key, appC.urn);
    const missing = await gql(key, `${org.urn}:no-such-app`);
    expect(foreign.json?.errors?.[0]?.extensions?.code).toBe('APP_NOT_FOUND');
    expect(foreign.json?.errors?.[0]?.message).toBe(missing.json?.errors?.[0]?.message);
    expect(toolText(await post(start({ app: appC.urn }), { key }))).toBe(`Error: ${foreign.json?.errors?.[0]?.message}`);
  });

  it('App key: another App is APP_NOT_FOUND on both surfaces', async () => {
    sessionless();
    const { rawKey } = await createDbAppWithKey(db, 'keyapp2', org.id);
    const g = await gql(rawKey, appB.urn);
    expect(g.json?.errors?.[0]?.extensions?.code).toBe('APP_NOT_FOUND');
    expect(toolText(await post(start({ app: appB.urn }), { key: rawKey }))).toBe(`Error: ${g.json?.errors?.[0]?.message}`);
  });
});
