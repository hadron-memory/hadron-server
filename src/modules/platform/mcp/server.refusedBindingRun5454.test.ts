/**
 * hadron-server#5454 item 5 (Jill, #5441 delta): the refused-binding pin in resolvers.appRun.personalDoor5077.test.ts injects
 * `sessionBindingRefused: true` through a cast. This file shows REAL MCP auth produces it: over the Streamable HTTP
 * transport (`handleMcpRequest`), an `X-Hadron-Session` header the owner may not bind (another user's session) is refused
 * by `bindPresentedSession` (src/modules/platform/lib/requestSessionBinding.ts), carried on that request as `requestSession.refused`, and folded by
 * `mcpRequestSessionContext` into the flag the person's-run gates refuse (cor:dmo:050:12). The same owner on the same
 * transport with no header, or with their own session, reads and launches.
 *
 * #5955 F7: `call()` fails on a JSON-RPC error instead of reading a missing result as '', the `initialized` notification's
 * status is asserted, and a second refusal cause (a session id that names nothing) is exercised beside another user's.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { mintAppRun } from '../jobs/appRuns.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const ON = 'PERSONAL_APP_RUNS_ENABLED';
let saved: string | undefined;
let server: Server;
let baseUrl: string;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
});

let ownerKey: string;
let runId: string;
let entryUrn: string;
let appId: string;
let ownSession: string;
let foreignSession: string;

beforeEach(async () => {
  saved = process.env[ON];
  process.env[ON] = 'true';
  await cleanDb(db);
  const handle = `rb${generateId().slice(-8).toLowerCase()}`;
  const owner = await db.user.create({ data: { handle } });
  const other = await db.user.create({ data: { handle: `${handle}x` } });
  const app = await db.app.create({ data: { name: `${handle} app`, urn: `${handle}:app`, ownerUserId: owner.id } });
  appId = app.id;
  const agent = await db.agent.create({ data: { name: `${handle} agent`, urn: `${handle}:agent`, ownerUserId: owner.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const memory = await db.memory.create({ data: { name: `${handle} flow`, urn: `${handle}:flow`, class: 'app', appId: app.id, ownerUserId: owner.id } });
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role: 'read-write' } });
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, nodeType: 'task', content: 'Say ok.' } });
  entryUrn = `hrn:node:${handle}:flow:entry`;
  runId = (await mintAppRun(db, {
    owner: { userId: owner.id }, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: entryUrn, publish: false,
    userId: owner.id, createdBy: owner.id,
  })).id;
  ownerKey = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  await db.userApiKey.create({ data: { userId: owner.id, keyHash: hashUserApiKey(ownerKey), keyPreview: ownerKey.slice(-4), createdBy: owner.id, issuedVia: 'portal', oauthScopes: ['mcp'] } });
  ownSession = (await db.session.create({ data: { id: generateId(), userId: owner.id }, select: { id: true } })).id;
  foreignSession = (await db.session.create({ data: { id: generateId(), userId: other.id }, select: { id: true } })).id;
});
afterEach(() => {
  if (saved === undefined) delete process.env[ON]; else process.env[ON] = saved;
});

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pin5454', version: '1.0.0' } },
};
async function post(body: unknown, opts: { mcpSession?: string; hadronSession?: string }) {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${ownerKey}`,
  };
  if (opts.mcpSession) headers['mcp-session-id'] = opts.mcpSession;
  if (opts.hadronSession) headers['x-hadron-session'] = opts.hadronSession;
  return fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}
async function open(): Promise<string> {
  const res = await post(initializeBody, {});
  expect(res.status).toBe(200);
  const id = res.headers.get('mcp-session-id')!;
  await res.text();
  const initialized = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { mcpSession: id });
  // A notification has no response body: the transport accepts it with 202.
  expect(initialized.status).toBe(202);
  await initialized.text();
  return id;
}
let rpc = 10;
async function call(mcpSession: string, name: string, args: Record<string, unknown>, hadronSession?: string): Promise<string> {
  const res = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } }, { mcpSession, hadronSession });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const data = raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? raw;
  const message = JSON.parse(data) as { error?: { code: number; message: string }; result?: { content?: Array<{ text?: string }> } };
  // A protocol failure must read as one, not as an empty answer that fails a string comparison later.
  if (message.error) throw new Error(`JSON-RPC error ${message.error.code}: ${message.error.message}`);
  const text = message.result?.content?.[0]?.text;
  if (typeof text !== 'string') throw new Error(`tools/call ${name} returned no text content: ${data}`);
  return text;
}

/** The two causes `bindPresentedSession` refuses that this file exercises: another user's session, and an id naming none. */
const refusedCauses = (): Array<[string, string]> => [['another user\'s session', foreignSession], ['a session id that names nothing', generateId()]];

describe('#5454 item 5: real MCP auth refuses a session binding, and the person\'s-run gates see it', () => {
  it('hadron_get_run: the owner reads the run, and with a refused session header on that request reads nothing', async () => {
    const m = await open();
    expect(await call(m, 'hadron_get_run', { ref: runId })).toContain(`Run ${runId}`);
    for (const [cause, header] of refusedCauses()) {
      expect(await call(m, 'hadron_get_run', { ref: runId }, header), cause).toBe('Run not found.');
    }
    // The refusal is request-local: the next request without the header reads again, and the owner's own session binds.
    expect(await call(m, 'hadron_get_run', { ref: runId })).toContain(`Run ${runId}`);
    expect(await call(m, 'hadron_get_run', { ref: runId }, ownSession)).toContain(`Run ${runId}`);
  });

  it('hadron_run_task: the refused binding starts no run; the owner\'s own session launches', async () => {
    const m = await open();
    for (const [cause, header] of refusedCauses()) {
      expect(await call(m, 'hadron_run_task', { urn: entryUrn, appRef: appId }, header), cause).toBe('Could not start run: Forbidden');
    }
    expect(await db.appRun.count()).toBe(1);
    expect(await call(m, 'hadron_run_task', { urn: entryUrn, appRef: appId }, ownSession)).toMatch(/^Run started: /);
    expect(await db.appRun.count()).toBe(2);
  });
});
