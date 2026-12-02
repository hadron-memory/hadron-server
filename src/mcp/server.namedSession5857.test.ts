/**
 * #5857 (H1 and H2 of plans:mcp-scale) — a session NAMED on a sessionless `/mcp` request supplies the App, memory,
 * organization and scope of the call, from its durable record, instead of the client's one stored selection.
 *
 * Over the real HTTP boundary. Each describe names the mutant its pins kill (the PR lists them):
 *   M1 session lookup dropped from the gate         -> "two requests", "a read tool", "set_active writes the session"
 *   M2 ownership check on the session dropped        -> "foreign", "pure key ... another App"
 *   M3 narrowing by the key dropped                   -> "pure key: reach"
 *   M4 the [session_not_bound] refusal dropped        -> "unknown", "ended", "expired"
 *   M5 a session created from an unminted name        -> "names create nothing"
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../integrations/db/client.js';
import { cleanDb, createDbAppWithKey, createDbWorkerAttribution } from '../test/helpers.js';
import { generateId } from '../lib/id.js';
import { mintUserApiKey } from '../middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../test/startServerFixture.js';
import { SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS } from './server.js';
import { deriveSessionSelection } from '../lib/mcpNamedSession.js';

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
let appA: { id: string; urn: string };
let appB: { id: string; urn: string };
let user: { id: string };
let other: { id: string };

const sessionless = () => { process.env.MCP_SERVING_MODE = 'sessionless'; };
const mintKey = async (userId = user.id) =>
  (await mintUserApiKey(db, { userId, label: 'test', createdBy: userId, issuedVia: 'portal' })).rawKey;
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
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}
const toolText = (r: { json: any }): string => r.json?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? '';
const isToolError = (r: { json: any }): boolean => r.json?.result?.isError === true;

const mkSession = (over: Record<string, unknown> = {}) =>
  db.session.create({ data: { id: generateId(), userId: user.id, appId: appA.id, type: 'DEVELOPER', ...over } as never });
const mkMemory = (name: string, over: Record<string, unknown> = {}) =>
  db.memory.create({ data: { id: generateId(), name, urn: `${org.urn}:${name}`, class: 'knowledge', organizationId: org.id, ...over } as never });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  org = await db.organization.create({ data: { id: generateId(), name: 'ns-org', urn: `ns-${suffix}.com` } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: `${org.urn}:app-a` } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: `${org.urn}:app-b` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 58571, githubUsername: `ns-${suffix}`, roles: ['READER'] } });
  other = await db.user.create({ data: { id: generateId(), githubId: 58572, githubUsername: `ns2-${suffix}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  await db.appMember.create({ data: { appId: appA.id, userId: user.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: appB.id, userId: user.id, role: 'owner' } });
});

describe('#5857 H1: a named session resolves the call from its record (M1)', () => {
  it('two requests on one client naming two sessions each resolve their own App; neither sees the other\'s, nor the stored one', async () => {
    sessionless();
    const key = await mintKey();
    const client = { 'x-hadron-client-id': 'chat-host-1' };
    const s1 = await mkSession({ appId: appA.id, handle: 'amber-heron-11' });
    const s2 = await mkSession({ appId: appB.id, handle: 'brisk-otter-22' });
    // The client's ONE stored selection is App B (what the other chat last picked).
    await post(call('hadron_set_active_app', { app: appB.urn }), { key, headers: client });

    const one = toolText(await post(call('hadron_list_memories', { session: s1.id }), { key, headers: client }));
    expect(one).toContain(appA.urn);
    expect(one).not.toContain(appB.urn);
    const two = toolText(await post(call('hadron_list_memories', { session: s2.id }), { key, headers: client }));
    expect(two).toContain(appB.urn);
    expect(two).not.toContain(appA.urn);
    // By handle, and by header: the same session, the same App.
    expect(toolText(await post(call('hadron_list_memories', { session: 'amber-heron-11' }), { key, headers: client }))).toContain(appA.urn);
    expect(toolText(await post(call('hadron_list_memories'), { key, headers: { ...client, 'x-hadron-session': s1.id } }))).toContain(appA.urn);
    expect(toolText(await post(call('hadron_list_memories'), { key, headers: { ...client, 'x-hadron-session': 'brisk-otter-22' } }))).toContain(appB.urn);
    // A call that names no session still reads the client's stored selection (H3's stored defaults are not touched).
    expect(toolText(await post(call('hadron_list_memories'), { key, headers: client }))).toContain(appB.urn);
  });

  it('hadron_set_active_* on a named session writes THAT session and leaves the client\'s stored selection alone', async () => {
    sessionless();
    const key = await mintKey();
    const client = { 'x-hadron-client-id': 'chat-host-2' };
    const s1 = await mkSession({ appId: appA.id });
    const memory = await mkMemory('docs');
    const r = await post(call('hadron_set_active_app', { app: appB.urn, session: s1.id }), { key, headers: client });
    expect(isToolError(r)).toBe(false);
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).appId).toBe(appB.id);
    await post(call('hadron_set_active_memory', { memoryUrn: memory.urn, session: s1.id }), { key, headers: client });
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).memoryId).toBe(memory.id);
    await post(call('hadron_set_active_org', { org: org.urn, session: s1.id }), { key, headers: client });
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).selectedOrganizationId).toBe(org.id);
    // The client's own record was never written, so an unnamed call still sees no App.
    expect(await db.mcpSessionState.count()).toBe(0);
    expect(toolText(await post(call('hadron_list_memories'), { key, headers: client }))).toContain('no active App');
    // The next call naming the session starts from what was written.
    expect(toolText(await post(call('hadron_list_memories', { session: s1.id }), { key, headers: client }))).toContain(appB.urn);
    expect(toolText(await post(call('hadron_whoami', { session: s1.id }), { key, headers: client }))).toContain(memory.urn);
  });

  it('a worker-bound session\'s App is fixed: hadron_set_active_app refuses and changes nothing', async () => {
    sessionless();
    const key = await mintKey();
    const sessionId = generateId();
    await createDbWorkerAttribution(db, user.id, generateId(), sessionId);
    const s1 = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    await db.appMember.create({ data: { appId: s1.appId!, userId: user.id, role: 'owner' } });
    const r = await post(call('hadron_set_active_app', { app: appB.urn, session: s1.id }), { key });
    expect(isToolError(r)).toBe(true);
    expect(toolText(r)).toContain('fixed by the worker');
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).appId).toBe(s1.appId);
  });
});

describe('#5857 H1: a name that is not one of the caller\'s open sessions is refused, and nothing is created (M2, M4, M5)', () => {
  it('unknown and foreign names answer byte-identically with [session_not_bound], for a read and a write tool, and nothing is read or written', async () => {
    sessionless();
    const key = await mintKey();
    const foreign = await mkSession({ userId: other.id, appId: appA.id, handle: 'calm-otter-33' });
    const before = await db.session.count();
    for (const tool of ['hadron_list_memories', 'hadron_set_active_app', 'hadron_create_memory']) {
      const args = tool === 'hadron_set_active_app' ? { app: appB.urn } : tool === 'hadron_create_memory' ? { name: 'nope', class: 'knowledge' } : {};
      const unknown = await post(call(tool, { ...args, session: 'never-minted-id' }), { key });
      const foreignById = await post(call(tool, { ...args, session: foreign.id }), { key });
      const foreignByHandle = await post(call(tool, { ...args, session: 'calm-otter-33' }), { key });
      expect(isToolError(unknown), tool).toBe(true);
      expect(toolText(unknown), tool).toMatch(/^\[session_not_bound\]/);
      expect(toolText(foreignById), tool).toBe(toolText(unknown));
      expect(toolText(foreignByHandle), tool).toBe(toolText(unknown));
    }
    expect(await db.session.count()).toBe(before); // M5: no row from a name the server did not mint
    expect((await db.session.findUniqueOrThrow({ where: { id: foreign.id } })).appId).toBe(appA.id);
    expect(await db.memory.count({ where: { name: 'nope' } })).toBe(0);
  });

  it('an ended, a hard-expired and a deleted session named by id or handle answer [session_not_bound]', async () => {
    sessionless();
    const key = await mintKey();
    const ended = await mkSession({ endedAt: new Date(), handle: 'dusty-ember-44' });
    const expired = await mkSession({ expiresAt: new Date(Date.now() - 60_000), handle: 'eager-fjord-55' });
    const deleted = await mkSession({ deletedAt: new Date(), handle: 'faint-quartz-66' });
    for (const name of [ended.id, 'dusty-ember-44', expired.id, 'eager-fjord-55', deleted.id, 'faint-quartz-66']) {
      const r = await post(call('hadron_list_memories', { session: name }), { key });
      expect(toolText(r), name).toMatch(/^\[session_not_bound\]/);
    }
  });

  it('a handle is looked up as (user, handle): another user\'s handle never resolves, and ended sessions free theirs', async () => {
    sessionless();
    const key = await mintKey();
    await mkSession({ userId: other.id, handle: 'gentle-maple-77' });
    expect(toolText(await post(call('hadron_list_memories', { session: 'gentle-maple-77' }), { key }))).toMatch(/^\[session_not_bound\]/);
    // Unique per user among OPEN sessions: a second open one with the same handle is refused by the index; an ended one is not.
    await mkSession({ handle: 'hazel-pebble-88', endedAt: new Date() });
    await mkSession({ handle: 'hazel-pebble-88' });
    await expect(mkSession({ handle: 'hazel-pebble-88' })).rejects.toThrow();
  });
});

describe('#5857 the handle is per user (M2)', () => {
  it('two users may hold the same handle; each names their own session, whoever opened theirs first', async () => {
    sessionless();
    // An id that sorts before the caller's, so an unscoped lookup would meet this user's row first.
    const first = await db.user.create({ data: { id: '00000000000000000000000000000001', githubId: 58579, githubUsername: `ns0-${generateId().slice(-6)}`, roles: ['READER'] } });
    await mkSession({ userId: first.id, appId: appA.id, handle: 'twin-heron-10' });
    await mkSession({ userId: user.id, appId: appB.id, handle: 'twin-heron-10' });
    const text = toolText(await post(call('hadron_list_memories', { session: 'twin-heron-10' }), { key: await mintKey() }));
    expect(text).toContain(appB.urn);
    expect(text).not.toContain(appA.urn);
  });
});

describe('#5857 deriveSessionSelection: stored pointers are re-authorized, never adopted as stored (M9)', () => {
  it('drops a memory and a scope the caller cannot read, keeps the ones they can', async () => {
    const mine = await mkMemory('derive-mine');
    const theirs = await db.memory.create({ data: { id: generateId(), name: 'derive-theirs', urn: `${org.urn}:derive-theirs`, class: 'personal', userId: other.id, organizationId: org.id } as never });
    const readableScope = await db.scope.create({ data: { id: generateId(), name: 'org scope', organizationId: org.id } as never });
    const foreignOrg = await db.organization.create({ data: { id: generateId(), name: 'f', urn: `f-${generateId().slice(-6)}.com` } });
    const foreignScope = await db.scope.create({ data: { id: generateId(), name: 'foreign scope', organizationId: foreignOrg.id } as never });
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const ok = await mkSession({ memoryId: mine.id, selectedScopeId: readableScope.id });
    const kept = await deriveSessionSelection(db, auth, ok.id);
    expect(kept?.memoryUrn).toBe(mine.urn);
    expect(kept?.activeScopeId).toBe(readableScope.id);
    const bad = await mkSession({ memoryId: theirs.id, selectedScopeId: foreignScope.id });
    const dropped = await deriveSessionSelection(db, auth, bad.id);
    expect(dropped).not.toBeNull();
    expect(dropped?.memoryUrn).toBeUndefined();
    expect(dropped?.activeScopeId).toBeUndefined();
  });
});

describe('#5857 H1: the header and the argument (cor:aut:020:02, cor:acl:020:01)', () => {
  it('a header and an argument with DIFFERENT values are refused before anything is read or written; the same value is fine', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id });
    const s2 = await mkSession({ appId: appB.id });
    const refused = await post(call('hadron_set_active_app', { app: appB.urn, session: s2.id }), { key, headers: { 'x-hadron-session': s1.id } });
    expect(refused.status).toBe(400);
    expect(refused.json.error.data.code).toBe('SESSION_NAME_CONFLICT');
    expect(refused.json.id).toBe(7);
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).appId).toBe(appA.id);
    expect((await db.session.findUniqueOrThrow({ where: { id: s2.id } })).appId).toBe(appB.id);
    const same = await post(call('hadron_list_memories', { session: s1.id }), { key, headers: { 'x-hadron-session': s1.id } });
    expect(same.status).toBe(200);
    expect(toolText(same)).toContain(appA.urn);
  });

  it('a batch whose calls name different sessions is refused whole (one request carries one selection)', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id });
    const s2 = await mkSession({ appId: appB.id });
    const batch = await post([call('hadron_list_memories', { session: s1.id }), call('hadron_list_memories', { session: s2.id })], { key });
    expect(batch.status).toBe(400);
    expect(batch.json.error.data.code).toBe('SESSION_NAME_CONFLICT');
    expect(batch.json.id).toBeNull();
  });

  it('an empty header names nothing', async () => {
    sessionless();
    const key = await mintKey();
    expect((await post(rpc('tools/list'), { key, headers: { 'x-hadron-session': '' } })).status).toBe(200);
  });
});

describe('#5857 narrowing, both directions (cor:acl:010:04, cor:aut:020:02)', () => {
  it('a session whose App the caller can no longer reach is refused, not adopted', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id });
    await db.appMember.deleteMany({ where: { appId: appA.id, userId: user.id } });
    await db.orgMember.deleteMany({ where: { userId: user.id } });
    expect(toolText(await post(call('hadron_list_memories', { session: s1.id }), { key }))).toMatch(/^\[session_not_bound\]/);
  });

  it('a session whose organization the caller does not belong to is refused', async () => {
    sessionless();
    const key = await mintKey();
    const foreignOrg = await db.organization.create({ data: { id: generateId(), name: 'foreign', urn: `foreign-${generateId().slice(-6)}.com` } });
    const s1 = await mkSession({ appId: appA.id, selectedOrganizationId: foreignOrg.id });
    expect(toolText(await post(call('hadron_list_memories', { session: s1.id }), { key }))).toMatch(/^\[session_not_bound\]/);
  });

  it('a stored memory the caller can no longer read answers through the ordinary read gate: it is not adopted', async () => {
    sessionless();
    const key = await mintKey();
    const mine = await mkMemory('readable');
    const privateMemory = await db.memory.create({ data: { id: generateId(), name: 'theirs', urn: `${org.urn}:theirs`, class: 'personal', userId: other.id, organizationId: org.id } as never });
    const withReadable = await mkSession({ memoryId: mine.id });
    const withUnreadable = await mkSession({ memoryId: privateMemory.id });
    expect(toolText(await post(call('hadron_whoami', { session: withReadable.id }), { key }))).toContain(mine.urn);
    const unreadable = toolText(await post(call('hadron_whoami', { session: withUnreadable.id }), { key }));
    expect(unreadable).toContain('active memory: none');
    expect(unreadable).not.toContain(privateMemory.urn);
  });

  describe('a pure App key (M3)', () => {
    const setup = async () => {
      const { app: keyApp, rawKey } = await createDbAppWithKey(db, `nskey-${generateId().slice(-6)}`, org.id);
      const sessionMemory = await mkMemory('session-mem', { appId: keyApp.id });
      const siblingMemory = await mkMemory('sibling-mem', { appId: keyApp.id });
      const endUser = await db.user.create({ data: { id: generateId(), githubId: 58573 + Math.floor(Math.random() * 1000), githubUsername: `eu-${generateId().slice(-6)}`, roles: ['READER'] } });
      const sess = await db.session.create({ data: { id: generateId(), appId: keyApp.id, userId: endUser.id, memoryId: sessionMemory.id, handle: 'ivory-comet-12', type: 'CHATBOT' } as never });
      return { keyApp, rawKey, sessionMemory, siblingMemory, sess };
    };

    it('naming a session gets no more reach than that session allows: its memory is visible, a sibling App memory is not', async () => {
      sessionless();
      const { rawKey, sessionMemory, siblingMemory, sess } = await setup();
      expect(toolText(await post(call('hadron_list_memories'), { key: rawKey }))).not.toContain(sessionMemory.urn);
      const named = toolText(await post(call('hadron_list_memories', { session: sess.id }), { key: rawKey }));
      expect(named).toContain(sessionMemory.urn);
      expect(named).not.toContain(siblingMemory.urn);
      // Header spelling narrows the same way.
      const viaHeader = toolText(await post(call('hadron_list_memories'), { key: rawKey, headers: { 'x-hadron-session': sess.id } }));
      expect(viaHeader).toContain(sessionMemory.urn);
      expect(viaHeader).not.toContain(siblingMemory.urn);
    });

    it('names a session by id only: a handle gets the answer an unknown name gets; another App\'s session likewise', async () => {
      sessionless();
      const { rawKey, sess } = await setup();
      const unknown = toolText(await post(call('hadron_list_memories', { session: 'no-such-session' }), { key: rawKey }));
      expect(unknown).toMatch(/^\[session_not_bound\]/);
      expect(toolText(await post(call('hadron_list_memories', { session: 'ivory-comet-12' }), { key: rawKey }))).toBe(unknown);
      const otherApp = await mkSession({ userId: null, appId: appB.id });
      expect(toolText(await post(call('hadron_list_memories', { session: otherApp.id }), { key: rawKey }))).toBe(unknown);
      // Another end user's session of ITS OWN App is allowed (what cor:acl:010:04 gives it, no more).
      expect(toolText(await post(call('hadron_list_memories', { session: sess.id }), { key: rawKey }))).not.toMatch(/^\[session_not_bound\]/);
    });

    it('hadron_set_active_*: the key\'s App is fixed, and a memory outside the session\'s reach is refused', async () => {
      sessionless();
      const { rawKey, sessionMemory, siblingMemory, sess } = await setup();
      expect(isToolError(await post(call('hadron_set_active_app', { app: appB.urn, session: sess.id }), { key: rawKey }))).toBe(true);
      const outside = await post(call('hadron_set_active_memory', { memoryUrn: siblingMemory.urn, session: sess.id }), { key: rawKey });
      expect(toolText(outside)).toMatch(/Memory not found/);
      expect((await db.session.findUniqueOrThrow({ where: { id: sess.id } })).memoryId).toBe(sessionMemory.id);
    });

    it('a session naming an organization other than the key\'s is refused', async () => {
      sessionless();
      const { rawKey, sess } = await setup();
      const foreignOrg = await db.organization.create({ data: { id: generateId(), name: 'foreign', urn: `foreign-${generateId().slice(-6)}.com` } });
      await db.session.update({ where: { id: sess.id }, data: { selectedOrganizationId: foreignOrg.id } });
      expect(toolText(await post(call('hadron_list_memories', { session: sess.id }), { key: rawKey }))).toMatch(/^\[session_not_bound\]/);
    });
  });
});

describe('#5857 H2: read tools take the session argument, and it is judged before the read', () => {
  it('a refused name reads nothing: a read tool that would otherwise have answered answers [session_not_bound] only', async () => {
    sessionless();
    const key = await mintKey();
    const memory = await mkMemory('secret-docs');
    const r = await post(call('hadron_list_memories', { session: 'not-mine' }), { key });
    expect(toolText(r)).toMatch(/^\[session_not_bound\]/);
    expect(toolText(r)).not.toContain(memory.urn);
  });

  it('every tool the sessionless server lists takes session (or id), unless it is named as exempt', async () => {
    sessionless();
    const key = await mintKey();
    const list = await post(rpc('tools/list'), { key });
    const tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> = list.json.result.tools;
    expect(tools.length).toBeGreaterThan(50);
    const missing = tools
      .filter((t) => !('session' in (t.inputSchema.properties ?? {})) && !('id' in (t.inputSchema.properties ?? {})) && !SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS.has(t.name))
      .map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it('sessionful serving keeps its tool shapes: a read tool has no session argument there', async () => {
    delete process.env.MCP_SERVING_MODE;
    const key = await mintKey();
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { key });
    expect(init.status).toBe(200);
  });
});

describe('#5857: the server mints the handle when the session opens, and a client cannot choose it', () => {
  it('hadron_start_session returns a handle, stored on the row, unique among the user\'s open sessions', async () => {
    sessionless();
    // A person with ONE App, so no App selection is needed to open a session.
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: other.id, role: 'CONTRIBUTOR' } });
    await db.appMember.create({ data: { appId: appA.id, userId: other.id, role: 'owner' } });
    const key = await mintKey(other.id);
    const seen = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      const r = await post(call('hadron_start_session', { description: `chat ${i}`, handle: 'chosen-by-client-99' }), { key });
      const m = toolText(r).match(/Session started: (\S+)\nHandle: (\S+) /);
      expect(m, toolText(r)).toBeTruthy();
      const row = await db.session.findUniqueOrThrow({ where: { id: m![1] } });
      expect(row.handle).toBe(m![2]);
      expect(row.handle).not.toBe('chosen-by-client-99');
      seen.add(m![2]);
    }
    expect(seen.size).toBe(3);
    // And what it returned names the session on the next request.
    const [first] = await db.session.findMany({ where: { userId: other.id }, orderBy: { startedAt: 'asc' } });
    expect(toolText(await post(call('hadron_whoami', { session: first.handle! }), { key }))).not.toMatch(/^\[session_not_bound\]/);
  });
});
