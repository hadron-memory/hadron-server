/**
 * #5606 (S1 of #1443) — the MCP side of "a delivered chat message records no
 * node read event".
 *
 * The issue's acceptance names MCP `hadron_team_chat_read` / `hadron_channel_read`
 * as delivery doors. They are not reachable doors: since the MCP team cut
 * (#3082) both are registered through `offTeamTool`, which registers nothing
 * with the SDK — `tools/list` omits them and a call answers the SDK's
 * unknown-tool error — and there is deliberately no test-only path back (V7
 * R4). The behavior the acceptance is about lives in the resolver those
 * handlers delegate to (`readChannelRoot`, no separate MCP recording), and is
 * pinned there by `resolvers.teamChatUsage5606.test.ts` plus the real `/graphql`
 * transport pin in `src/modules/platform/api/graphql/teamChatDelivery5606.http.test.ts` — the
 * CLI's production read path. Findings:
 * hrn:node:hadronmemory.com:hadron-server:findings:mcp-acceptance-for-off-team-tool-pins-at-resolver
 *
 * What THIS file pins over the real /mcp transport:
 *   1. Vera's condition 2 (scope is the delivery, not the node type):
 *      `hadron_get_node` on a chat-message URN still records exactly one
 *      `read` — the generic node door is untouched.
 *   2. The two chat-read doors are CLOSED (a call answers unknown-tool,
 *      `tools/list` omits them), so the acceptance's MCP items are pinned at
 *      the delegated resolver by design, not by omission.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../lib/channels.js';
import { appendChatMessage } from '../lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../core/lib/nodeCrypto.js';
import { emitNodeUrnV2 } from '../../../shared/lib/urnEmit.js';
import { drainNodeUsage } from '../../analytics/lib/usageRecorder.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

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

let org: { id: string; urn: string };
let holder: { id: string };
let app: { id: string };
let memory: { id: string; urn: string };
let channel: { id: string; chatRootNodeId: string; memoryId: string; loc: string };
let userKey: string;

async function say(body: string): Promise<{ loc: string }> {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  const { inserted } = await appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({
      data: {
        id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq,
        messageChannelId: channel.id, content: body, data: { authorUserId: holder.id, authorName: 'holder', mentions: [] },
      },
      select: { loc: true },
    }),
    { asChannel: true });
  return inserted;
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'mcp-u5606', urn: `mcp-u5606-${suffix}.com` } });
  holder = await db.user.create({ data: { id: generateId(), githubId: 96_501, githubUsername: `u5606-${suffix}`, handle: `holder-${suffix.slice(0, 8)}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.id}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.id}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id }, select: { id: true, urn: true } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: holder.id, asDefaultOfAppId: app.id });
  channel = { id: made.channel.id, chatRootNodeId: made.rootId, memoryId: memory.id, loc: 'chats:team' };
  mcpSessionId = undefined; // each test mints a fresh key: the cached MCP session would 401
  ({ rawKey: userKey } = await mintUserApiKey(db, { userId: holder.id, label: null, createdBy: holder.id, issuedVia: 'test' }));
});

// ── the real Streamable HTTP transport ──────────────────────────────────────
const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'u5606', version: '1.0.0' } },
};
async function post(body: unknown, mcpSession?: string): Promise<globalThis.Response> {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${userKey}`,
  };
  if (mcpSession) headers['mcp-session-id'] = mcpSession;
  return fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}
async function open(): Promise<string> {
  const res = await post(initializeBody);
  expect(res.status).toBe(200);
  const id = res.headers.get('mcp-session-id')!;
  await res.text();
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, id);
  return id;
}
let rpc = 100;
async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; error?: { code: number; message: string } }> {
  const res = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } }, await session());
  expect(res.status).toBe(200);
  const raw = await res.text();
  const data = raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? raw;
  const parsed = JSON.parse(data) as { result?: { content?: Array<{ text?: string }> }; error?: { code: number; message: string } };
  return { text: parsed.result?.content?.[0]?.text ?? '', error: parsed.error };
}
let mcpSessionId: string | undefined;
const session = async () => mcpSessionId ?? (mcpSessionId = await open());

describe('#5606 the generic node door keeps recording (Vera condition 2)', () => {
  it('hadron_get_node on a chat-message URN still records exactly one read', async () => {
    const msg = await say('counted by the generic read');

    const { text } = await call('hadron_get_node', { urn: emitNodeUrnV2(memory.urn, msg.loc) });
    expect(text).toContain('counted by the generic read');

    await drainNodeUsage(db);
    const reads = await db.usageEvent.findMany({ where: { type: 'read' } });
    expect(reads).toHaveLength(1);
    const node = await db.node.findFirstOrThrow({ where: { memoryId: channel.memoryId, loc: msg.loc } });
    expect(reads[0].nodeId).toBe(node.id);
  });
});

describe('#5606 the MCP chat-read doors are closed (#3082), so the acceptance pins at the resolver', () => {
  it('a call to either chat-read tool answers the SDK unknown-tool error', async () => {
    const teamRead = await call('hadron_team_chat_read', { app: app.id });
    expect(teamRead.error?.code).toBe(-32602);
    expect(teamRead.error?.message).toContain('hadron_team_chat_read');

    const channelRead = await call('hadron_channel_read', { channel: channel.id });
    expect(channelRead.error?.code).toBe(-32602);
    expect(channelRead.error?.message).toContain('hadron_channel_read');

    await drainNodeUsage(db);
    expect(await db.usageEvent.findMany({ where: { type: 'read' } })).toEqual([]);
  });

  it('tools/list omits both chat-read tools', async () => {
    const res = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/list' }, await session());
    expect(res.status).toBe(200);
    const raw = await res.text();
    const data = raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? raw;
    const names = ((JSON.parse(data).result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    expect(names).not.toContain('hadron_team_chat_read');
    expect(names).not.toContain('hadron_channel_read');
    expect(names).toContain('hadron_get_node'); // the list itself is sound
  });
});
