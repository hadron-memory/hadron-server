/**
 * #5475 — the optional P3s from the reviews of #4631 (stored MCP selections keyed on the OAuth client, #2605;
 * hrn:node:hadronmemory.com:specs:cor:acl:020:01, rulings 6 and 7).
 *
 * Items pinned here, by the issue's numbering:
 *  1. the `oauth:` prefix check: a non-OAuth `issuedVia` longer than the prefix, or one sharing its letters but not
 *     its colon, carries no OAuth client;
 *  3. a swallowed save failure logs one warn line naming its step and the Prisma code only, and the call succeeds;
 *  5a. adoption answers false when a copied pointer is deleted between the read and the create (a real P2003);
 *  5b. an OAuth caller that also sends `X-Hadron-Client-Id` adopts the user's default on its first open;
 *  5c. the whole selection (App, memory, organization, scope) carries through copy then adopt;
 *  6. a per-user record whose pointers are all null is not adopted, so a later real selection still is.
 * Items 2, 4 and 7 are a refactor, a comment and one home for the prefix: the #2605 tests and item 1 cover them.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../../shared/integrations/db/client.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { mintUserApiKey, type AuthContext } from '../../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';
import {
  adoptUserDefault,
  loadMcpSessionState,
  saveActiveApp,
  saveActiveMemory,
  saveActiveOrg,
  saveActiveScope,
  USER_DEFAULT_CLIENT_KEY,
} from '../../lib/mcpSessionState.js';

let server: Server;
let baseUrl: string;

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
let org: { id: string; urn: string };

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  org = await db.organization.create({ data: { id: generateId(), name: 'p3-org', urn: `p3-${suffix}.com` } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: `${org.urn}:app-a` } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: `${org.urn}:app-b` } });
  // Two Apps, so App scope is ambiguous without a selection and a restore is observable.
  user = await db.user.create({ data: { id: generateId(), githubId: 54750, githubUsername: `p3-${suffix}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  await db.appMember.create({ data: { appId: appA.id, userId: user.id, role: 'owner' } });
  await db.appMember.create({ data: { appId: appB.id, userId: user.id, role: 'owner' } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const mintKey = async (issuedVia: string) =>
  (await mintUserApiKey(db, { userId: user.id, label: 'test', createdBy: user.id, issuedVia })).rawKey;

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } },
};
const callBody = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });

function mcpFetch(rawKey: string, body: unknown, opts: { sessionId?: string; clientId?: string } = {}) {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${rawKey}`,
  };
  if (opts.sessionId) headers['mcp-session-id'] = opts.sessionId;
  if (opts.clientId) headers['x-hadron-client-id'] = opts.clientId;
  return fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function connect(rawKey: string, clientId?: string): Promise<string> {
  const res = await mcpFetch(rawKey, initializeBody, { clientId });
  await res.text();
  const sid = res.headers.get('mcp-session-id');
  expect(sid).toBeTruthy();
  return sid!;
}

async function call(rawKey: string, sessionId: string, name: string, args: Record<string, unknown> = {}, clientId?: string) {
  return (await mcpFetch(rawKey, callBody(name, args), { sessionId, clientId })).text();
}

async function select(rawKey: string, app: { urn: string }, clientId?: string) {
  const sid = await connect(rawKey, clientId);
  return call(rawKey, sid, 'hadron_set_active_app', { app: app.urn }, clientId);
}

async function scopeOnReconnect(rawKey: string, clientId?: string) {
  const sid = await connect(rawKey, clientId);
  return call(rawKey, sid, 'hadron_list_memories', {}, clientId);
}

const oauthAuth = (clientId: string) => ({ userId: user.id, roles: ['READER'], oauthClientId: clientId }) as AuthContext;
const rowOf = (clientKey: string) =>
  db.mcpSessionState.findUnique({ where: { userId_clientKey: { userId: user.id, clientKey } } });

type UpsertArgs = Parameters<typeof db.mcpSessionState.upsert>[0];
/** The same upsert naming an App id that does not exist, so the database raises a real P2003 on it. */
const withMissingApp = (args: UpsertArgs, appId: string): UpsertArgs =>
  ({ ...args, create: { ...args.create, appId }, update: { ...args.update, appId } }) as unknown as UpsertArgs;

/** Every console.warn call whose first argument names an `mcp_selection.` step. */
const selectionWarns = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter((args) => typeof args[0] === 'string' && args[0].startsWith('mcp_selection.'));

describe('#5475 item 1 — only an `oauth:` issuedVia carries an OAuth client', () => {
  // The middleware's check must be the prefix itself: `issuedVia.length > 6` (the only other fixture, `portal`, is 6
  // characters) or `startsWith('oauth')` (colon dropped) would read either credential below as an OAuth client and
  // persist its selection under a derived key.
  for (const issuedVia of ['admin-bootstrap-token', 'oauthx:abc']) {
    it(`a credential issued via '${issuedVia}' that sends no client id is not persisted`, async () => {
      const key = await mintKey(issuedVia);
      expect(await select(key, appA)).toContain('Active App set to');
      expect(await scopeOnReconnect(key)).toContain('no active App');
      expect(await db.mcpSessionState.count({ where: { userId: user.id } })).toBe(0);
    });
  }
});

describe('#5475 item 3 — a swallowed save failure logs its step and the Prisma code only', () => {
  it("the client's own save: one `mcp_selection.save_failed` line with the code, and the save still resolves", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A real fault on the real write: the App id does not exist, so the upsert raises P2003.
    const missingApp = generateId();
    await expect(saveActiveApp(db, oauthAuth('dcr_desktop'), 'oauth:dcr_desktop', missingApp)).resolves.toBeUndefined();
    const lines = selectionWarns(warn);
    expect(lines).toEqual([['mcp_selection.save_failed', { code: 'P2003' }]]);
    const text = JSON.stringify(lines);
    for (const secret of [user.id, 'dcr_desktop', missingApp]) expect(text).not.toContain(secret);
  });

  it.each([
    ['client save', 'ECONNREFUSED', 'mcp_selection.save_failed'],
    ['default copy', 'client-key-secret-5949', 'mcp_selection.copy_default_failed'],
  ] as const)('redacts a non-Prisma code from the %s failure log (#5949)', async (step, rawCode, expectedStep) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const original = db.mcpSessionState.upsert.bind(db.mcpSessionState);
    vi.spyOn(db.mcpSessionState, 'upsert').mockImplementation(((args: UpsertArgs) => {
      const isDefault = args.where.userId_clientKey?.clientKey === USER_DEFAULT_CLIENT_KEY;
      if ((step === 'default copy') === isDefault) {
        return Promise.reject(Object.assign(new Error('private row data'), { code: rawCode }));
      }
      return original(args);
    }) as unknown as typeof original);
    await expect(saveActiveApp(db, oauthAuth('dcr_desktop'), 'oauth:dcr_desktop', appA.id)).resolves.toBeUndefined();
    expect(selectionWarns(warn)).toEqual([[expectedStep, { code: 'none' }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(rawCode);
    if (step === 'default copy') expect((await rowOf('oauth:dcr_desktop'))?.appId).toBe(appA.id);
  });

  it("the copy to the user's record: one `mcp_selection.copy_default_failed` line, and the client's own save stands", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Fail only the per-user record's write, with a real P2003: the write is replayed against an App id that does
    // not exist. The client's own row is written as normal.
    const original = db.mcpSessionState.upsert.bind(db.mcpSessionState);
    const missingApp = generateId();
    vi.spyOn(db.mcpSessionState, 'upsert').mockImplementation(((args: UpsertArgs) =>
      original(args.where.userId_clientKey?.clientKey === USER_DEFAULT_CLIENT_KEY ? withMissingApp(args, missingApp) : args)
    ) as unknown as typeof original);
    await expect(saveActiveApp(db, oauthAuth('dcr_desktop'), 'oauth:dcr_desktop', appA.id)).resolves.toBeUndefined();
    const lines = selectionWarns(warn);
    expect(lines).toEqual([['mcp_selection.copy_default_failed', { code: 'P2003' }]]);
    const text = JSON.stringify(lines);
    for (const secret of [user.id, 'dcr_desktop', appA.id, missingApp]) expect(text).not.toContain(secret);
    expect((await rowOf('oauth:dcr_desktop'))?.appId).toBe(appA.id);
    expect(await rowOf(USER_DEFAULT_CLIENT_KEY)).toBeNull();
  });

  it('over MCP: hadron_set_active_app still answers success when the store write fails, with one warn line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const original = db.mcpSessionState.upsert.bind(db.mcpSessionState);
    const missingApp = generateId();
    // Every store write fails with a real P2003, the client's own first: its row is never written, so the copy
    // finds nothing to copy and logs nothing.
    vi.spyOn(db.mcpSessionState, 'upsert').mockImplementation(((args: UpsertArgs) =>
      original(withMissingApp(args, missingApp))) as unknown as typeof original);
    const key = await mintKey('oauth:dcr_desktop');
    expect(await select(key, appA)).toContain('Active App set to');
    const lines = selectionWarns(warn);
    expect(lines).toEqual([['mcp_selection.save_failed', { code: 'P2003' }]]);
    expect(JSON.stringify(lines)).not.toContain(user.id);
  });
});

describe('#5475 item 5a — adoption when a copied pointer is deleted under it', () => {
  it('answers false and writes no client row on the real P2003', async () => {
    const scope = await db.scope.create({ data: { id: generateId(), name: 'p3-scope', organizationId: org.id } });
    await saveActiveScope(db, oauthAuth('dcr_desktop'), 'oauth:dcr_desktop', scope.id);
    expect((await rowOf(USER_DEFAULT_CLIENT_KEY))?.scopeId).toBe(scope.id);
    // The scope is hard-deleted between adoption's read of the per-user record and its create of the client's copy:
    // the create then names a scope that no longer exists, and the database raises P2003.
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'mcpSessionState') return Reflect.get(target, prop, receiver);
        const delegate = target.mcpSessionState;
        return new Proxy(delegate, {
          get(d, p, r) {
            if (p !== 'findUnique') return Reflect.get(d, p, r);
            return async (...args: unknown[]) => {
              const found = await (delegate.findUnique as (...a: unknown[]) => Promise<unknown>)(...args);
              await target.scope.delete({ where: { id: scope.id } });
              return found;
            };
          },
        });
      },
    }) as PrismaClient;
    expect(await adoptUserDefault(racing, user.id, 'oauth:dcr_phone')).toBe(false);
    expect(await rowOf('oauth:dcr_phone')).toBeNull();
  });
});

describe('#5475 item 5b — an OAuth caller that sends a client id still starts from the user default', () => {
  it('adopts on its first open under its own header key (ruling 7: it is an OAuth caller either way)', async () => {
    const desktop = await mintKey('oauth:dcr_desktop');
    const phone = await mintKey('oauth:dcr_phone');
    expect(await select(desktop, appA)).toContain('Active App set to');
    const text = await scopeOnReconnect(phone, 'phone-window-1');
    expect(text).toContain(appA.urn);
    expect(text).not.toContain('no active App');
    expect((await rowOf('phone-window-1'))?.appId).toBe(appA.id);
  });
});

describe('#5475 item 5c — the whole selection carries through copy then adopt', () => {
  it('App, memory, organization and scope chosen by one OAuth client all arrive in a new OAuth client', async () => {
    const memory = await db.memory.create({
      data: { id: generateId(), class: 'knowledge', name: 'docs', urn: `${org.urn}:docs`, organizationId: org.id, visibility: 'ORGANIZATION' },
    });
    const scope = await db.scope.create({ data: { id: generateId(), name: 'p3-scope', organizationId: org.id } });
    const desktop = oauthAuth('dcr_desktop');
    await saveActiveApp(db, desktop, 'oauth:dcr_desktop', appA.id);
    await saveActiveMemory(db, desktop, 'oauth:dcr_desktop', memory.id);
    await saveActiveOrg(db, desktop, 'oauth:dcr_desktop', org.id);
    await saveActiveScope(db, desktop, 'oauth:dcr_desktop', scope.id);
    const restored = await loadMcpSessionState(db, oauthAuth('dcr_phone'), 'oauth:dcr_phone');
    expect(restored).toMatchObject({ appId: appA.id, memoryUrn: memory.urn, activeOrgId: org.id, activeScopeId: scope.id });
  });
});

describe('#5475 item 6 — an all-null per-user record is not adopted', () => {
  it('writes no client row, and the client adopts a later real selection on its next first open', async () => {
    // Clearing a scope on a fresh OAuth client writes a row with every pointer null, and copies it to the user.
    await saveActiveScope(db, oauthAuth('dcr_desktop'), 'oauth:dcr_desktop', null);
    const own = await rowOf(USER_DEFAULT_CLIENT_KEY);
    expect(own).toMatchObject({ appId: null, memoryId: null, organizationId: null, scopeId: null });

    expect(await loadMcpSessionState(db, oauthAuth('dcr_phone'), 'oauth:dcr_phone')).toEqual({});
    expect(await rowOf('oauth:dcr_phone')).toBeNull();

    await saveActiveApp(db, oauthAuth('dcr_cursor'), 'oauth:dcr_cursor', appB.id);
    expect(await loadMcpSessionState(db, oauthAuth('dcr_phone'), 'oauth:dcr_phone')).toMatchObject({ appId: appB.id });
  });
});
