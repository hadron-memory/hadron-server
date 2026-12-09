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
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../test/appWithKey.js';
import { createDbWorkerAttribution } from '../test/workerAttribution.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS } from '../../../composition/mcp/server.js';
import { bindNamedSession, raiseNamedSessionOutcome, resolveNamedSessionOutcome } from '../lib/requestSessionBinding.js';
import { bindResolutionOf, deriveSessionSelection, namedSessionOfRequest, saveSessionSelection } from '../lib/mcpNamedSession.js';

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

  it('a foreign superseded session answers like an unknown name (no 409); the caller\'s own keeps its typed refusal (Jane F1)', async () => {
    sessionless();
    const key = await mintKey();
    const unknown = await post(call('hadron_list_memories', { session: 'never-minted-id' }), { key });
    const foreignSuperseded = await mkSession({ userId: other.id, endedAt: new Date(), endReason: 'superseded' });
    const foreign = await post(call('hadron_list_memories', { session: foreignSuperseded.id }), { key });
    expect(foreign.status).toBe(unknown.status);
    expect(foreign.status).toBe(200);
    expect(toolText(foreign)).toBe(toolText(unknown));
    const own = await mkSession({ endedAt: new Date(), endReason: 'superseded' });
    const ownRes = await post(call('hadron_list_memories', { session: own.id }), { key });
    expect(ownRes.status).toBe(409);
  });

  it('a foreign session whose id equals a handle cannot shadow it (Rook P2-1)', async () => {
    sessionless();
    const key = await mintKey();
    const mine = await mkSession({ handle: 'brisk-linden-12' });
    await mkSession({ id: 'brisk-linden-12', userId: other.id, endedAt: new Date(), endReason: 'superseded' });
    const r = await post(call('hadron_list_memories', { session: 'brisk-linden-12' }), { key });
    expect(r.status).toBe(200);
    expect(toolText(r)).not.toMatch(/^\[session_not_bound\]/);
    expect(mine.id).toBeTruthy();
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

describe('#5857 one request, one resolved selection (blind F1, F2, F4)', () => {
  it('a batch where one call names a session and another names none is refused whole, so the unnamed write never lands in the named selection', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id });
    const batch = await post([call('hadron_set_active_app', { app: appB.urn, session: s1.id }), call('hadron_set_active_app', { app: appB.urn })], { key });
    expect(batch.status).toBe(400);
    expect(batch.json.error.data.code).toBe('SESSION_NAME_CONFLICT');
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).appId).toBe(appA.id);
    // With a header over the whole batch every call is in that session: fine.
    const ok = await post([call('hadron_list_memories'), call('hadron_list_memories')], { key, headers: { 'x-hadron-session': s1.id } });
    expect(ok.status).toBe(200);
  });

  it('a hadron_end_session whose id is not the session the request names conflicts, and both sessions stay open', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id });
    const s2 = await mkSession({ appId: appB.id });
    const refused = await post(call('hadron_end_session', { id: s2.id }), { key, headers: { 'x-hadron-session': s1.id } });
    expect(refused.status).toBe(400);
    expect(refused.json.error.data.code).toBe('SESSION_NAME_CONFLICT');
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).endedAt).toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: s2.id } })).endedAt).toBeNull();
    // Ending the very session it names is not a conflict.
    const same = await post(call('hadron_end_session', { id: s1.id }), { key, headers: { 'x-hadron-session': s1.id } });
    expect(same.status).toBe(200);
  });

  it('an id and its own handle, and two spellings of one handle, name ONE session: no conflict', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id, handle: 'keen-lantern-31' });
    const idAndHandle = await post(call('hadron_list_memories', { session: 'keen-lantern-31' }), { key, headers: { 'x-hadron-session': s1.id } });
    expect(idAndHandle.status).toBe(200);
    expect(toolText(idAndHandle)).toContain(appA.urn);
    const spellings = await post([call('hadron_list_memories', { session: 'keen-lantern-31' }), call('hadron_list_memories', { session: 'KEEN-Lantern-31' })], { key });
    expect(spellings.status).toBe(200);
    // Still refused when they really differ.
    const s2 = await mkSession({ appId: appB.id, handle: 'lucid-orchard-42' });
    expect((await post(call('hadron_list_memories', { session: 'lucid-orchard-42' }), { key, headers: { 'x-hadron-session': s1.id } })).status).toBe(400);
    expect(s2.id).toBeTruthy();
  });
});

describe('#5857 a selection that was not stored is never reported as stored (blind F3, second F1)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('a rejected write answers [selection_not_stored], not success, and the row keeps its old value', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id });
    vi.spyOn(db.session, 'updateMany').mockRejectedValueOnce(new Error('connection reset'));
    const r = await post(call('hadron_set_active_app', { app: appB.urn, session: s1.id }), { key });
    expect(isToolError(r)).toBe(true);
    expect(toolText(r)).toMatch(/^\[selection_not_stored\]/);
    expect(toolText(r)).toContain('database refused');
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).appId).toBe(appA.id);
  });

  it('a zero-row update (the session ended since the request began) is reported as gone', async () => {
    const ended = await mkSession({ endedAt: new Date() });
    expect(await saveSessionSelection(db, ended.id, { appId: appB.id })).toBe('gone');
    expect((await db.session.findUniqueOrThrow({ where: { id: ended.id } })).appId).toBe(appA.id);
    const open = await mkSession();
    expect(await saveSessionSelection(db, open.id, { appId: appB.id })).toBe('stored');
    vi.spyOn(db.session, 'updateMany').mockRejectedValueOnce(new Error('x'));
    expect(await saveSessionSelection(db, open.id, { appId: appA.id })).toBe('failed');
  });

  it('set_active_memory, _org and _scope report an unstored write the same way', async () => {
    sessionless();
    const key = await mintKey();
    const s1 = await mkSession({ appId: appA.id });
    const memory = await mkMemory('unstored');
    const scope = await db.scope.create({ data: { id: generateId(), name: 'sc', organizationId: org.id } as never });
    for (const [tool, args] of [
      ['hadron_set_active_memory', { memoryUrn: memory.urn }],
      ['hadron_set_active_org', { org: org.urn }],
      ['hadron_set_active_scope', { scope: scope.id }],
    ] as const) {
      vi.spyOn(db.session, 'updateMany').mockRejectedValueOnce(new Error('x'));
      const r = await post(call(tool, { ...args, session: s1.id }), { key });
      expect(toolText(r), tool).toMatch(/^\[selection_not_stored\]/);
    }
    const row = await db.session.findUniqueOrThrow({ where: { id: s1.id } });
    expect([row.memoryId, row.selectedOrganizationId, row.selectedScopeId]).toEqual([null, null, null]);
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
  it('refuses a session that has ended or been deleted (Rook F1)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    expect(await deriveSessionSelection(db, auth, (await mkSession()).id)).not.toBeNull();
    expect(await deriveSessionSelection(db, auth, (await mkSession({ endedAt: new Date() })).id)).toBeNull();
    expect(await deriveSessionSelection(db, auth, (await mkSession({ deletedAt: new Date() })).id)).toBeNull();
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

  it('an owned id that equals another session\'s handle resolves id-first in the conflict check too (Joost D1)', async () => {
    sessionless();
    const key = await mintKey();
    const a = await mkSession({ id: 'amber-lynx-31' });
    const b = await mkSession({ handle: 'amber-lynx-31' });
    // header names A by id, the argument names B by id: two sessions, so a conflict, and the write lands on neither
    const r = await post(call('hadron_set_active_app', { app: appB.urn, session: b.id }), { key, headers: { 'x-hadron-session': a.id } });
    expect(r.status).toBe(400);
    expect(r.text).toMatch(/SESSION_NAME_CONFLICT/);
    expect((await db.session.findUniqueOrThrow({ where: { id: a.id } })).appId).toBe(appA.id);
    expect((await db.session.findUniqueOrThrow({ where: { id: b.id } })).appId).toBe(appA.id);
    // the same string everywhere names one session: the write lands on A alone
    const same = await post(call('hadron_set_active_app', { app: appB.urn, session: a.id }), { key, headers: { 'x-hadron-session': a.id } });
    expect(same.status).toBe(200);
    expect(isToolError(same)).toBe(false);
    expect((await db.session.findUniqueOrThrow({ where: { id: a.id } })).appId).toBe(appB.id);
    expect((await db.session.findUniqueOrThrow({ where: { id: b.id } })).appId).toBe(appA.id);
  });

  it('another user\'s handle and its own session id conflict exactly like two unknown names (Rook F2)', async () => {
    sessionless();
    const key = await mintKey();
    const foreign = await mkSession({ userId: other.id, handle: 'quiet-osprey-52' });
    const asForeign = await post(call('hadron_list_memories', { session: foreign.id }), { key, headers: { 'x-hadron-session': 'quiet-osprey-52' } });
    const asUnknown = await post(call('hadron_list_memories', { session: 'unknown-b-id' }), { key, headers: { 'x-hadron-session': 'unknown-a-id' } });
    expect(asForeign.status).toBe(400);
    expect(asUnknown.status).toBe(400);
    expect(asForeign.text).toMatch(/SESSION_NAME_CONFLICT/);
    expect(asForeign.json?.error).toEqual(asUnknown.json?.error);
  });

  it('the conflict check hands the dispatcher the session id it resolved, so a name is resolved once (Joost D1)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const s1 = await mkSession({ handle: 'solid-marmot-61' });
    const body = call('hadron_list_memories', { session: 'solid-marmot-61' });
    expect(await namedSessionOfRequest(db, auth, undefined, body)).toEqual({ name: s1.id, resolvedId: true, conflict: false });
    // a name that resolves to none stands for itself
    expect(await namedSessionOfRequest(db, auth, undefined, call('hadron_list_memories', { session: 'no-such-name' })))
      .toEqual({ name: 'no-such-name', resolvedId: false, conflict: false });
  });

  it('a session that ends after the check is refused, never retried as a handle that equals its id (Joost D1)', async () => {
    const auth = (): never => ({ userId: user.id, roles: ['READER'] } as never);
    const a = await mkSession({ id: 'ember-wolf-77' });
    const b = await mkSession({ handle: 'ember-wolf-77' });
    const checked = await namedSessionOfRequest(db, auth(), undefined, call('hadron_list_memories', { session: a.id }));
    expect(checked).toEqual({ name: a.id, resolvedId: true, conflict: false });
    await db.session.update({ where: { id: a.id }, data: { endedAt: new Date() } }); // A ends between the check and the bind
    expect(await bindNamedSession(db, auth(), checked.name!, { resolution: 'id' })).toBeNull();
    // and even resolved as a name, the id of one of the caller's own sessions is never read as B's handle
    const again = await resolveNamedSessionOutcome(db, auth(), checked.name!);
    expect(again.binding).toBeNull();
    expect(b.id).toBeTruthy();
  });

  it('an owned ended or superseded id that equals another session\'s handle is refused, never resolved to that session (Joost F1)', async () => {
    sessionless();
    const key = await mintKey();
    const ended = await mkSession({ id: 'gilded-newt-81', endedAt: new Date() });
    const target = await mkSession({ handle: 'gilded-newt-81' });
    expect(await namedSessionOfRequest(db, { userId: user.id, roles: ['READER'] } as never, undefined, call('hadron_list_memories', { session: ended.id })))
      .toEqual({ name: ended.id, resolvedId: false, conflict: false });
    const r = await post(call('hadron_set_active_app', { app: appB.urn }), { key, headers: { 'x-hadron-session': ended.id } });
    expect(toolText(r)).toMatch(/^\[session_not_bound\]/);
    expect((await db.session.findUniqueOrThrow({ where: { id: target.id } })).appId).toBe(appA.id);
    // superseded: the caller's own session keeps its typed refusal, and the shadowed session is untouched
    const sup = await mkSession({ id: 'jade-finch-82', endedAt: new Date(), endReason: 'superseded' });
    const target2 = await mkSession({ handle: 'jade-finch-82' });
    const r2 = await post(call('hadron_set_active_app', { app: appB.urn }), { key, headers: { 'x-hadron-session': sup.id } });
    expect(r2.status).toBe(409);
    expect((await db.session.findUniqueOrThrow({ where: { id: target2.id } })).appId).toBe(appA.id);
  });

  it('a conflict is judged before an owned superseded id can raise its typed refusal (Joost F1 at d956309d)', async () => {
    sessionless();
    const key = await mintKey();
    const sup = await mkSession({ id: 'opal-crane-93', endedAt: new Date(), endReason: 'superseded' });
    const live = await mkSession();
    // header = own superseded id, argument = another session: a CONFLICT (400), not the superseded refusal (409)
    const conflict = await post(call('hadron_list_memories', { session: live.id }), { key, headers: { 'x-hadron-session': sup.id } });
    expect(conflict.status).toBe(400);
    expect(conflict.text).toMatch(/SESSION_NAME_CONFLICT/);
    // the reverse order is the same conflict
    const reverse = await post(call('hadron_list_memories', { session: sup.id }), { key, headers: { 'x-hadron-session': live.id } });
    expect(reverse.status).toBe(400);
    expect(reverse.text).toMatch(/SESSION_NAME_CONFLICT/);
    // named alone, the same superseded id still answers its typed refusal; agreeing selectors are not a conflict
    const alone = await post(call('hadron_list_memories', {}), { key, headers: { 'x-hadron-session': sup.id } });
    expect(alone.status).toBe(409);
    expect(alone.json?.code).toBe('SESSION_SUPERSEDED');
    const agree = await post(call('hadron_list_memories', { session: sup.id }), { key, headers: { 'x-hadron-session': sup.id } });
    expect(agree.status).toBe(409);
    expect(agree.json?.code).toBe('SESSION_SUPERSEDED');
  });

  it('a name that resolved to no session at the check is not looked up again at the bind (Joost F2)', async () => {
    const auth = (): never => ({ userId: user.id, roles: ['READER'] } as never);
    const checked = await namedSessionOfRequest(db, auth(), undefined, call('hadron_list_memories', { session: 'late-bloom-90' }));
    expect(checked).toEqual({ name: 'late-bloom-90', resolvedId: false, conflict: false });
    const late = await mkSession({ handle: 'late-bloom-90' }); // created after the check
    expect(await bindNamedSession(db, auth(), checked.name!, { resolution: 'none' })).toBeNull();
    // looked up again it WOULD be adopted: the carried outcome is what refuses it
    expect((await resolveNamedSessionOutcome(db, auth(), checked.name!)).binding?.sessionId).toBe(late.id);
  });

  it('only the dispatcher modes reach the bind: no default, and any other value throws instead of resolving the name (#6023)', async () => {
    const auth = (): never => ({ userId: user.id, roles: ['READER'] } as never);
    const live = await mkSession({ handle: 'brisk-lynx-12' });
    // the name would resolve as a handle; none of these may adopt it
    for (const resolution of [undefined, 'name', 'handle', ''] as unknown[]) {
      await expect(bindNamedSession(db, auth(), 'brisk-lynx-12', { resolution } as never), String(resolution)).rejects.toThrow(/resolution must be/);
    }
    await expect(bindNamedSession(db, auth(), 'brisk-lynx-12', undefined as never)).rejects.toThrow();
    // the two real modes still bind by id and refuse an unresolved name
    expect(await bindNamedSession(db, auth(), live.id, { resolution: 'id' })).toBe(live.id);
    expect(await bindNamedSession(db, auth(), 'brisk-lynx-12', { resolution: 'none' })).toBeNull();
  });

  it('raiseNamedSessionOutcome raises the superseded refusal first, then a refusal fault, and nothing for a clean outcome (#6023)', () => {
    const superseded = new Error('superseded');
    const fault = new Error('fault');
    expect(() => raiseNamedSessionOutcome({ binding: null, supersededRefusal: superseded as never, refusalFault: { error: fault } })).toThrow(superseded);
    expect(() => raiseNamedSessionOutcome({ binding: null, supersededRefusal: null, refusalFault: { error: fault } })).toThrow(fault);
    expect(() => raiseNamedSessionOutcome({ binding: null, supersededRefusal: null })).not.toThrow();
  });

  it('bindResolutionOf maps a resolved name to \'id\' and an unresolved one to \'none\', fed by the check (Rook F1)', async () => {
    expect(bindResolutionOf({ resolvedId: true })).toBe('id');
    expect(bindResolutionOf({ resolvedId: false })).toBe('none');
    // and the check's own outcome feeds it: a handle resolves to its id, an unknown name resolves to nothing
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const s1 = await mkSession({ handle: 'mellow-ibis-44' });
    const known = await namedSessionOfRequest(db, auth, undefined, call('hadron_list_memories', { session: 'mellow-ibis-44' }));
    expect([known.name, bindResolutionOf(known)]).toEqual([s1.id, 'id']);
    const unknown = await namedSessionOfRequest(db, auth, undefined, call('hadron_list_memories', { session: 'nobody-home-00' }));
    expect(bindResolutionOf(unknown)).toBe('none');
  });

  it('the check resolves each name once: an unresolved name costs one resolution and no second pass (Beckett P2)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const findUnique = vi.spyOn(db.session, 'findUnique');
    const findFirst = vi.spyOn(db.session, 'findFirst');
    try {
      await namedSessionOfRequest(db, auth, undefined, call('hadron_list_memories', { session: 'no-such-name-1' }));
      // one resolution = the binding read, the ownership read and the handle read; a second pass would double them
      expect(findUnique.mock.calls.length).toBe(2);
      expect(findFirst.mock.calls.length).toBe(1);
    } finally {
      findUnique.mockRestore();
      findFirst.mockRestore();
    }
  });

  it('the refusal is decided by the first resolution: no read after it can change the answer, for a single selector (Beckett F1, F3)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const sup = await mkSession({ endedAt: new Date(), endReason: 'superseded' });
    const body = call('hadron_list_memories', { session: sup.id });
    let count = 0;
    let limit = Number.POSITIVE_INFINITY;
    const wrap = (name: 'findUnique' | 'findFirst') => {
      const original = (db.session[name] as unknown as (...a: unknown[]) => unknown).bind(db.session);
      return vi.spyOn(db.session as any, name).mockImplementation(((...a: unknown[]) => {
        count += 1;
        if (count > limit) throw new Error('late read');
        return original(...a);
      }) as never);
    };
    const spies = [wrap('findUnique'), wrap('findFirst')];
    try {
      // the budget is what ONE resolution of the name reads, measured on the resolver alone
      const outcome = await resolveNamedSessionOutcome(db, auth as never, sup.id);
      expect(outcome.supersededRefusal).not.toBeNull();
      limit = count;
      count = 0;
      // the whole check (resolve, compare, raise) may read no more than that: any read after the resolution fails
      await expect(namedSessionOfRequest(db, auth, undefined, body)).rejects.toMatchObject({ extensions: { code: 'SESSION_SUPERSEDED' } });
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('a session that is superseded between the handle read and its binding load still owes its typed refusal (Beckett F2)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const s1 = await mkSession({ handle: 'tawny-heron-55' });
    const original = db.session.findFirst.bind(db.session) as (...a: unknown[]) => Promise<unknown>;
    let ended = false;
    const spy = vi.spyOn(db.session as any, 'findFirst').mockImplementation((async (...a: unknown[]) => {
      const out = await original(...a);
      const where = (a[0] as { where?: { handle?: unknown } } | undefined)?.where;
      if (!ended && where && where.handle !== undefined && out) {
        ended = true; // the transition lands after the open-handle read, before the binding load
        await db.session.update({ where: { id: s1.id }, data: { endedAt: new Date(), endReason: 'superseded' } });
      }
      return out;
    }) as never);
    try {
      await expect(namedSessionOfRequest(db, auth, undefined, call('hadron_list_memories', { session: 'tawny-heron-55' })))
        .rejects.toMatchObject({ extensions: { code: 'SESSION_SUPERSEDED' } });
    } finally {
      spy.mockRestore();
    }
  });

  it('a handle-matched session that changes hands and is superseded before its binding load answers uniformly, never a typed 409 (Jane F1 at 5ef0432a)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const s1 = await mkSession({ handle: 'slate-wren-31' });
    const original = db.session.findFirst.bind(db.session) as (...a: unknown[]) => Promise<unknown>;
    let moved = false;
    const spy = vi.spyOn(db.session as any, 'findFirst').mockImplementation((async (...a: unknown[]) => {
      const out = await original(...a);
      const where = (a[0] as { where?: { handle?: unknown } } | undefined)?.where;
      if (!moved && where && where.handle !== undefined && out) {
        moved = true; // the session changes hands and is superseded after the handle read
        await db.session.update({ where: { id: s1.id }, data: { userId: other.id, endedAt: new Date(), endReason: 'superseded' } });
      }
      return out;
    }) as never);
    try {
      const outcome = await resolveNamedSessionOutcome(db, auth, 'slate-wren-31');
      expect(moved).toBe(true);
      expect(outcome.binding).toBeNull();
      expect(outcome.supersededRefusal).toBeNull();
      expect(outcome.refusalFault).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('a refusal that cannot be built does not mask a conflict: the conflict is still answered (Beckett F2 at 5ef0432a)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const sup = await mkSession({ endedAt: new Date(), endReason: 'superseded' });
    const live = await mkSession();
    const original = db.session.findUnique.bind(db.session) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db.session as any, 'findUnique').mockImplementation((async (...a: unknown[]) => {
      const select = (a[0] as { select?: { endReason?: unknown } } | undefined)?.select;
      if (select && select.endReason !== undefined) throw new Error('refusal read failed');
      return original(...a);
    }) as never);
    try {
      // header = own superseded id (its refusal cannot be built), argument = another session: the conflict wins
      const checked = await namedSessionOfRequest(db, auth, sup.id, call('hadron_list_memories', { session: live.id }));
      expect(checked.conflict).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('a name repeated as the selector and as the end_session id is resolved once (Jane P3)', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const findUnique = vi.spyOn(db.session as any, 'findUnique');
    const findFirst = vi.spyOn(db.session as any, 'findFirst');
    try {
      const body = call('hadron_end_session', { session: 'repeat-name-1', id: 'repeat-name-1' });
      const result = await namedSessionOfRequest(db, auth, undefined, body);
      expect(result).toEqual({ name: 'repeat-name-1', resolvedId: false, conflict: false });
      expect(findUnique.mock.calls.length).toBe(2);
      expect(findFirst.mock.calls.length).toBe(1);
    } finally {
      findUnique.mockRestore();
      findFirst.mockRestore();
    }
  });

  it('a superseded refusal comes from the one resolution: a conflict-free own superseded id raises it from the check', async () => {
    const auth = { userId: user.id, roles: ['READER'] } as never;
    const sup = await mkSession({ endedAt: new Date(), endReason: 'superseded' });
    await expect(namedSessionOfRequest(db, auth, undefined, call('hadron_list_memories', { session: sup.id })))
      .rejects.toMatchObject({ extensions: { code: 'SESSION_SUPERSEDED' } });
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

  it('every tool the sessionless server lists takes the session argument (hadron_end_session: id), unless it is named as exempt', async () => {
    sessionless();
    const key = await mintKey();
    const list = await post(rpc('tools/list'), { key });
    const tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> = list.json.result.tools;
    expect(tools.length).toBeGreaterThan(50);
    const argumentOf = (name: string) => (name === 'hadron_end_session' ? 'id' : 'session');
    const missing = tools
      .filter((t) => !(argumentOf(t.name) in (t.inputSchema.properties ?? {})) && !SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS.has(t.name))
      .map((t) => t.name);
    expect(missing).toEqual([]);
    // Exact argument per tool: each tool carries its own argument as a string and NOT the other one (#6023), so a tool that swapped
    // `session` for `id` (or took both) fails, not only one that lost it.
    for (const t of tools.filter((x) => !SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS.has(x.name))) {
      const props = t.inputSchema.properties ?? {};
      const own = argumentOf(t.name);
      const other = own === 'id' ? 'session' : 'id';
      expect((props[own] as { type?: string } | undefined)?.type, `${t.name}.${own}`).toBe('string');
      if (t.name === 'hadron_end_session') expect(other in props, `${t.name} must not take ${other}`).toBe(false);
    }
    expect(tools.filter((x) => 'session' in (x.inputSchema.properties ?? {})).map((x) => x.name).sort())
      .toEqual(tools.filter((x) => !SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS.has(x.name) && x.name !== 'hadron_end_session').map((x) => x.name).sort());
    // The exempt ones really do not take it (the set names what is exempt, nothing more).
    for (const t of tools.filter((x) => SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS.has(x.name) && x.name !== 'hadron_start_session')) {
      expect('session' in (t.inputSchema.properties ?? {}), t.name).toBe(false);
    }
  });

  it('sessionful serving keeps its tool shapes: a read tool has no session argument there', async () => {
    delete process.env.MCP_SERVING_MODE;
    const key = await mintKey();
    const init = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    expect(init.status).toBe(200);
    const sid = init.headers.get('mcp-session-id')!;
    await init.text();
    const list = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}`, 'mcp-session-id': sid },
      body: JSON.stringify(rpc('tools/list')),
    });
    const text = await list.text();
    const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop() ?? text;
    const tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> = JSON.parse(data).result.tools;
    expect('session' in (tools.find((t) => t.name === 'hadron_list_memories')!.inputSchema.properties ?? {})).toBe(false);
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
