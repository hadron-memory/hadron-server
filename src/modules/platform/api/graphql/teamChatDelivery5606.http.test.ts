/**
 * #5606 (S1 of #1443) — team-chat DELIVERY over the real `/graphql` transport:
 * the door the CLI actually reads through (`hadron team chat read` posts here
 * with `X-Hadron-Session`), and — since the #3082 MCP team cut closed the MCP
 * chat-read tools — the only real transport door left for a chat read. The
 * resolver-level pins live in `schema/resolvers.teamChatUsage5606.test.ts`.
 *
 *   RED on main: the delivered page records 0 `read` usage events. The
 *     heartbeat pins are RED on main only where NO other carrier exists —
 *     the DY-1 pin (the keep-alive refuses a no-userId principal, so on
 *     main the read event carried the liveness and nothing bumped
 *     `Session.updatedAt`). The user-key pins' worker is LIVE, so the #1540
 *     keep-alive bumps the same column on main too: their heartbeat asserts
 *     liveness parity, never delivery-touch isolation.
 *   Parity (green on both trees): `hasLiveSession` stays true — cor:agt:020:11
 *     rule 3: reading team chat is a drive of the session, whatever carries it.
 *
 * Both credential shapes that can carry a session header: a user key (strict
 * own-session ownership) and a pure App key (owns every session of its App —
 * the DY-1 shape whose only heartbeat WAS the attributed read event).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../lib/workerSignature.js';
import { serveEveryAgent } from '../../test/servedBootPrompt.js';
import { ensureChannelWithRoot } from '../../lib/channels.js';
import { appendChatMessage } from '../../lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { drainNodeUsage } from '../../../analytics/lib/usageRecorder.js';
import { APP_KEY_PREFIX, hashAppKey, mintUserApiKey } from '../../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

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
let agent: { id: string };
let app: { id: string };
let memory: { id: string; urn: string };
let channel: { id: string; chatRootNodeId: string; memoryId: string; loc: string };
let workerId: string;
let sessionId: string;
let appKeyRaw: string;
let userKey: string;

async function say(body: string, c: { id: string; chatRootNodeId: string; memoryId: string; loc: string } = channel): Promise<void> {
  const enc = await getMemoryEncryptionInfo(db, c.memoryId);
  await appendChatMessage(db, { id: c.chatRootNodeId, memoryId: c.memoryId, loc: c.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({
      data: {
        id: generateId(), memoryId: c.memoryId, loc: `${c.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq,
        messageChannelId: c.id, content: body, data: { authorUserId: holder.id, authorName: 'holder', mentions: [] },
      },
    }),
    { asChannel: true });
}

const QUERY = `query($app: ID!) { teamChatMessages(appRef: $app) { items { seq body } total } }`;
const CHANNEL_QUERY = `query($ch: ID!) { channelMessages(channelRef: $ch) { items { seq body } total } }`;

async function gql(key: string, query: string, variables: Record<string, string>, hadronSession?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      ...(hadronSession ? { 'x-hadron-session': hadronSession } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  return { status: res.status, body: await res.json() };
}

async function readTeamChat(key: string, hadronSession?: string): Promise<{ status: number; body: any }> {
  return gql(key, QUERY, { app: app.id }, hadronSession);
}

const sessionRow = () => db.session.findUniqueOrThrow({ where: { id: sessionId } });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'gql-u5606', urn: `gql-u5606-${suffix}.com` } });
  holder = await db.user.create({ data: { id: generateId(), githubId: 96_701, githubUsername: `g5606-${suffix}`, handle: `drv-${suffix.slice(0, 8)}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.id}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.id}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id }, select: { id: true, urn: true } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: holder.id, asDefaultOfAppId: app.id });
  channel = { id: made.channel.id, chatRootNodeId: made.rootId, memoryId: memory.id, loc: 'chats:team' };
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Nora', slug: 'nora' }, select: { id: true } });
  workerId = worker.id;
  // The worker-bound session both credentials share: the user key owns it as
  // its user, the App key as a session of its App.
  sessionId = generateId();
  const stale = new Date(Date.now() - 60_000);
  await db.session.create({ data: { id: sessionId, appId: app.id, userId: holder.id, agentId: agent.id, workerId, type: 'DEVELOPER', startedAt: stale, updatedAt: stale } });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'u5606' } });
  appKeyRaw = raw;
  ({ rawKey: userKey } = await mintUserApiKey(db, { userId: holder.id, label: null, createdBy: holder.id, issuedVia: 'test' }));
  await serveEveryAgent(db);
});

describe('#5606 delivery over the real /graphql door', () => {
  it('a user key with X-Hadron-Session: the page delivers, 0 read events, the session heartbeats', async () => {
    await say('one');
    await say('two');
    // The worker is LIVE, so the #1540 keep-alive bumps `updatedAt` here too —
    // on main no less. The bump below is liveness parity (cor:agt:020:11 rule
    // 3), not delivery-touch isolation; the isolated shape is the DY-1 pin.
    const before = (await sessionRow()).updatedAt;

    const { status, body } = await readTeamChat(userKey, sessionId);
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data.teamChatMessages.total).toBe(2);
    expect(body.data.teamChatMessages.items).toHaveLength(2);

    await drainNodeUsage(db);
    expect(await db.usageEvent.findMany({ where: { type: 'read' } })).toEqual([]);
    expect((await sessionRow()).updatedAt!.getTime()).toBeGreaterThan(before!.getTime());
    const worker = await db.worker.findUniqueOrThrow({ where: { id: workerId } });
    await expect(resolvers.Worker.hasLiveSession(worker, {}, { db, userId: holder.id, roles: [] } as never)).resolves.toBe(true);
  });

  it('a pure App key with X-Hadron-Session: the TEAM door stays isolated — empty page, 0 read events, no heartbeat', async () => {
    // Corrected premise: the team door delivers NOTHING to this principal
    // (`getAccessibleMemoryIds` hard-isolates a session-bound App key to the
    // session's scoped memories; the team space is not one). Green on main no
    // less than here — an empty page recorded nothing there either, so no
    // carrier is lost on this door. The shape's real delivered page (and its
    // heartbeat parity) is the session-scoped Channel below.
    await say('not for the key');
    const before = (await sessionRow()).updatedAt;

    const { status, body } = await readTeamChat(appKeyRaw, sessionId);
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data.teamChatMessages.total).toBe(0);

    await drainNodeUsage(db);
    expect(await db.usageEvent.findMany({ where: { type: 'read' } })).toEqual([]);
    expect((await sessionRow()).updatedAt).toEqual(before);
  });

  it('a pure App key with X-Hadron-Session reads the session-scoped Channel (DY-1): delivers, 0 read events, the session heartbeats', async () => {
    // The real DY-1 carrier: the session's own scoped memory is the one reach
    // this principal keeps, and on main the delivery's attributed read event
    // was the session's single heartbeat (`ownLiveSessionWorker` refuses a
    // no-userId principal). RED on main: read events recorded, and nothing
    // bumps `updatedAt`; here the delivery touch writes the heartbeat.
    const scratch = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:scratch-${generateId()}`, name: 'session scratch', class: 'app', appId: app.id, userMemoryOfAgentId: agent.id },
      select: { id: true },
    });
    const made = await ensureChannelWithRoot(db, { memoryId: scratch.id, loc: 'chats:session', name: 'session', createdBy: holder.id });
    await db.session.update({ where: { id: sessionId }, data: { memoryId: scratch.id } });
    const sessionChannel = { id: made.channel.id, chatRootNodeId: made.rootId, memoryId: scratch.id, loc: 'chats:session' };
    await say('for the key', sessionChannel);
    const before = (await sessionRow()).updatedAt;

    const { status, body } = await gql(appKeyRaw, CHANNEL_QUERY, { ch: sessionChannel.id }, sessionId);
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data.channelMessages.total).toBe(1);
    expect(body.data.channelMessages.items).toHaveLength(1);

    await drainNodeUsage(db);
    expect(await db.usageEvent.findMany({ where: { type: 'read' } })).toEqual([]);
    expect((await sessionRow()).updatedAt!.getTime()).toBeGreaterThan(before!.getTime());
    const worker = await db.worker.findUniqueOrThrow({ where: { id: workerId } });
    await expect(resolvers.Worker.hasLiveSession(worker, {}, { db, userId: holder.id, roles: [] } as never)).resolves.toBe(true);
  });

  it('a user key with no session header: the page delivers and records 0 read events', async () => {
    await say('no session to heartbeat');
    const before = (await sessionRow()).updatedAt;

    const { status, body } = await readTeamChat(userKey);
    expect(status).toBe(200);
    expect(body.data.teamChatMessages.total).toBe(1);

    await drainNodeUsage(db);
    expect(await db.usageEvent.findMany({ where: { type: 'read' } })).toEqual([]);
    // Nobody drove the session: the heartbeat column does not move.
    expect((await sessionRow()).updatedAt).toEqual(before);
  });
});
