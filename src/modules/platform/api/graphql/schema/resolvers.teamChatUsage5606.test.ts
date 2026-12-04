/**
 * #5606 (S1 of #1443) — team-chat DELIVERY records no node read event.
 *
 * A chat message delivered to a reader is not a node read the platform meters:
 * the five delivery doors (GraphQL `teamChatMessages` / `channelMessages`, MCP
 * `hadron_team_chat_read` / `hadron_channel_read`, run tool `team_chat_read`)
 * stop recording `read` usage events; writes stay recorded and history is not
 * rewritten. This file pins the GraphQL doors and the usage-aggregation
 * surfaces; `server.teamChatUsage5606.test.ts` pins the MCP doors over the real
 * transport and `teamChatTools.usage5606.test.ts` the run tool.
 *
 *   RED on main (these assertions fail there — main records one `read` event
 *     per delivered message): the delivery doors leave 0 new `read` events,
 *     and the aggregation surfaces (`usageActivity` both scopes,
 *     `memoryUsageSummary`) show none of them.
 *   GREEN by design (regression guards for what must NOT move): posts still
 *     record exactly one `write`; generic node reads still record; refusals
 *     are unchanged and record nothing; a chat read through an own live
 *     worker session still heartbeats it (cor:agt:020:11 rule 3 — liveness
 *     parity is a spec requirement, not an optimization).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { drainNodeUsage } from '../../../../analytics/lib/usageRecorder.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { encryptNodeFieldsWithKey, getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { appendChatMessage } from '../../../lib/chatRoot.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { workerSlugBase } from '../../../lib/workerSlug.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { TEAM_CHAT_LOC } from './resolvers.teamChat.js';
import { effectiveWindows, loadStallInputs, stallCandidates } from '../../../../proj/lib/agentTasks/stall.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

function ctx(userId?: string, extra: Partial<Context> = {}): Context {
  return { db, userId, roles: ['READER'], ...extra } as Context;
}

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected rejection with extensions.code=${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

let org: { id: string; urn: string };
let admin: { id: string };
let member: { id: string; handle: string };
let reader: { id: string; handle: string };
let outsider: { id: string };
let app: { id: string; urn: string };

const post = (c: Context, args: Record<string, unknown> = {}) =>
  M.createTeamChatMessage({}, { appRef: app.id, body: 'hello team', ...args }, c);
const readTeam = (c: Context, args: Record<string, unknown> = {}) =>
  Q.teamChatMessages({}, { appRef: app.id, ...args }, c);

/** The shared app-class memory the bootstrap provisioned for this App's team
 * chat (NOT the Team Agent's system memory — findOrCreateAppClassMemory
 * mints a separate one). Resolved from the chats:team root. */
async function chatMemoryId(): Promise<string> {
  const root = await db.node.findFirstOrThrow({
    // loc-scope-ok: scoped to the fixture App via the memory relation
    where: { loc: TEAM_CHAT_LOC, deletedAt: null, memory: { appId: app.id, class: 'app' } },
    select: { memoryId: true },
  });
  return root.memoryId;
}

/** The team chat's Channel row (the bootstrap mints one, as default of the App). */
async function teamChannel(): Promise<{ id: string }> {
  const memoryId = await chatMemoryId();
  return db.channel.findFirstOrThrow({
    where: { loc: TEAM_CHAT_LOC, deletedAt: null, memoryId },
    select: { id: true },
  });
}

/** The fire-and-forget recorder is drained before every count (#1189). */
const drain = () => drainNodeUsage(db);
const readEvents = () => db.usageEvent.findMany({ where: { type: 'read' } });
const writeEvents = () => db.usageEvent.findMany({ where: { type: 'write' } });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({
    data: { id: generateId(), name: 'tcu-org', urn: `tcu-org-${suffix}.com` },
  });
  admin = await db.user.create({
    data: { id: generateId(), githubId: 95301, githubUsername: `tcu-admin-${suffix}`, roles: ['READER'] },
  });
  member = await db.user.create({
    data: {
      id: generateId(),
      githubId: 95302,
      githubUsername: `tcu-member-${suffix}`,
      handle: `bob-${suffix.replace(/[^a-z0-9-]/gi, '')}`,
      roles: ['READER'],
    },
    select: { id: true, handle: true },
  });
  reader = await db.user.create({
    data: { id: generateId(), githubId: 95303, githubUsername: `tcu-reader-${suffix}`, handle: `rex-${suffix.replace(/[^a-z0-9-]/gi, '')}`, roles: ['READER'] },
  });
  outsider = await db.user.create({
    data: { id: generateId(), githubId: 95304, githubUsername: `tcu-outsider-${suffix}`, roles: ['READER'] },
  });
  await db.orgMember.create({
    data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' },
  });

  const teamAgent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  app = await db.app.create({
    data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` },
  });
  await db.appAgent.create({ data: { appId: app.id, agentId: teamAgent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: reader.id, role: 'reader' } });
  await serveEveryAgent(db); // #2712: binds need a served prompt
});

/** A worker + its open DEVELOPER session driven by `userId` — the #974 shape. */
async function workerSession(userId: string, name = 'Iris'): Promise<{ workerId: string; sessionId: string }> {
  const teamAgent = await db.appAgent.findFirstOrThrow({ where: { appId: app.id } });
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.agentId, name, slug: workerSlugBase(name) },
  });
  const sessionId = generateId();
  await db.session.create({
    data: { id: sessionId, appId: app.id, userId, agentId: teamAgent.agentId, workerId: worker.id },
  });
  return { workerId: worker.id, sessionId };
}

/**
 * The one shape a pure App key carrying `X-Hadron-Session` can actually get a
 * DELIVERED chat page from: a Channel hosted in the session's own scoped
 * memory. `getAccessibleMemoryIds` hard-isolates that principal to
 * `sessionScopedMemoryIds` (the session's memory + the agent's system memory),
 * so the TEAM space is out of its reach (pinned separately) — but a Channel in
 * the session memory itself delivers, and on main THAT delivery's attributed
 * read event was the session's single heartbeat carrier
 * (`ownLiveSessionWorker` refuses a no-userId principal, so no other chat-read
 * path touched the row).
 *
 * The memory is the `startAgentSession` scratch shape: app-class, tied to this
 * App and its agent, no worker, no owner — no per-user license needed
 * (`identityMemoryLicensed` passes it through). `userId` omitted mints the
 * session PERSON-LESS (the DY-1 RESUME shape: only that may a pure App key
 * resume — `resumeDecision` refuses a user-bound one with NOT_OWNER).
 */
async function sessionScopedChannel(userId: string | undefined, name = 'Nell'): Promise<{
  workerId: string; sessionId: string; channel: { id: string; memoryId: string; rootId: string; loc: string };
}> {
  const teamAgent = await db.appAgent.findFirstOrThrow({ where: { appId: app.id } });
  const memory = await db.memory.create({
    data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:scratch-${generateId()}`,
      name: 'session scratch', class: 'app', appId: app.id, userMemoryOfAgentId: teamAgent.agentId,
    },
    select: { id: true },
  });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:session', name: 'session', createdBy: userId ?? null });
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.agentId, name, slug: workerSlugBase(name) },
  });
  const sessionId = generateId();
  await db.session.create({
    data: { id: sessionId, appId: app.id, userId, agentId: teamAgent.agentId, workerId: worker.id, memoryId: memory.id },
  });
  return { workerId: worker.id, sessionId, channel: { id: made.channel.id, memoryId: memory.id, rootId: made.rootId, loc: 'chats:session' } };
}

/** Append one canonical message to a Channel fixture (the raw write the say-paths use). */
async function sayIn(c: { id: string; memoryId: string; rootId: string; loc: string }, body: string): Promise<void> {
  const enc = await getMemoryEncryptionInfo(db, c.memoryId);
  await appendChatMessage(db, { id: c.rootId, memoryId: c.memoryId, loc: c.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({
      data: {
        id: generateId(), memoryId: c.memoryId, loc: `${c.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq,
        messageChannelId: c.id, content: body, data: { authorUserId: member.id, authorName: 'member', mentions: [] },
      },
    }),
    { asChannel: true });
}

/**
 * The delivery-touch isolation fixture: a session whose worker is RETIRED, so
 * the #1540 keep-alive (`ownLiveSessionWorker` matches only an un-retired
 * worker) cannot touch the row, with `startedAt`/`updatedAt` backdated five
 * minutes — any bump a pin asserts can only come from the delivery touch.
 * Returns the backdate stamp to assert against.
 */
async function retiredStaleSession(userId: string, name = 'Mave'): Promise<{ sessionId: string; stale: Date }> {
  const { sessionId } = await workerSession(userId, name);
  await db.worker.update({ where: { id: (await db.session.findUniqueOrThrow({ where: { id: sessionId } })).workerId! }, data: { retiredAt: new Date() } });
  const stale = new Date(Date.now() - 5 * 60_000);
  await db.session.update({ where: { id: sessionId }, data: { startedAt: stale, updatedAt: stale } });
  return { sessionId, stale };
}

describe('#5606 delivery records no read event (RED on main)', () => {
  it('teamChatMessages delivers the page and records 0 new read events', async () => {
    await post(ctx(member.id), { body: 'one' });
    await post(ctx(member.id), { body: 'two' });
    await post(ctx(member.id), { body: 'three' });

    const page = await readTeam(ctx(member.id));
    expect(page.items).toHaveLength(3);

    await drain();
    expect(await readEvents()).toEqual([]);
  });

  it('channelMessages delivers the page and records 0 new read events', async () => {
    await post(ctx(member.id), { body: 'first' });
    await post(ctx(member.id), { body: 'second' });
    // The team-chat bootstrap mints a real Channel (spec 049): deliver through it.
    const channel = await teamChannel();

    const page = await Q.channelMessages({}, { channelRef: channel.id }, ctx(member.id));
    expect(page.items).toHaveLength(2);

    await drain();
    expect(await readEvents()).toEqual([]);
  });

  it('usageActivity — own scope — stays empty over a window holding only chat reads', async () => {
    await post(ctx(member.id), { body: 'before the window' });
    await drain(); // the post's write event predates the window below
    const from = new Date();

    const page = await readTeam(ctx(member.id));
    expect(page.items).toHaveLength(1);
    await drain();

    const buckets = await Q.usageActivity({}, { from: from.toISOString() }, ctx(member.id));
    expect(buckets).toEqual([]);
  });

  it('usageActivity — memoryRefs scope — stays empty for the chat memory', async () => {
    await post(ctx(member.id), { body: 'before the window' });
    await drain();
    const from = new Date();

    const page = await readTeam(ctx(member.id));
    expect(page.items).toHaveLength(1);
    await drain();

    const buckets = await Q.usageActivity(
      {},
      { from: from.toISOString(), memoryRefs: [await chatMemoryId()] },
      ctx(member.id),
    );
    expect(buckets).toEqual([]);
  });

  it('memoryUsageSummary has no read row for the delivered messages', async () => {
    await post(ctx(member.id), { body: 'counted as a write, never as a read' });
    const page = await readTeam(ctx(member.id));
    expect(page.items).toHaveLength(1);
    await drain();

    const rows = await Q.memoryUsageSummary({}, { memoryRef: await chatMemoryId() }, ctx(member.id));
    expect(rows.filter((r: { type: string }) => r.type === 'read')).toEqual([]);
    // …while the write row the POST recorded stays (writes are not touched).
    expect(rows.some((r: { type: string }) => r.type === 'write')).toBe(true);
  });

  it('a mentions-filtered page that DELIVERS rows records 0 read events (the mentions branch)', async () => {
    // The mentions branch of readChannelRoot is its own call site; this pins
    // it with rows actually delivered through it (the earlier empty-mentions
    // probe never reaches a recording shape on main).
    await post(ctx(member.id), { body: `@${reader.handle} you are mentioned` });
    const page = await readTeam(ctx(reader.id), { mentionsRef: reader.id, limit: 10 });
    expect(page.items).toHaveLength(1);

    await drain();
    expect(await readEvents()).toEqual([]);
  });
});

describe('#5606 what must NOT move (guards; green on main except the RED-marked heartbeat pins)', () => {
  it('a post still records exactly one write, attributed to the poster', async () => {
    const msg = await post(ctx(member.id), { body: 'still counted' });
    await drain();
    const events = await writeEvents();
    expect(events).toHaveLength(1);
    expect(events[0].nodeId).toBe(msg.nodeId);
    expect(events[0].userId).toBe(member.id);
    expect(events[0].memoryId).toBe(await chatMemoryId());
  });

  it('a count-only probe (limit: 0) and an empty mentions page record 0 reads and heartbeat nothing', async () => {
    // Carries a session whose ONLY possible carrier is the delivery itself:
    // the worker is retired, so the #1540 keep-alive (which touches EVERY
    // successful read through an owned live worker session, even limit: 0 —
    // found while pinning) refuses, and on main an empty batch recorded
    // nothing. A probe that delivers nothing must touch no session either.
    const { sessionId, stale } = await retiredStaleSession(member.id);
    await post(ctx(member.id), { body: 'seed' });

    expect((await readTeam(ctx(member.id, { sessionId }), { limit: 0 })).items).toHaveLength(0);
    const page = await readTeam(ctx(member.id, { sessionId }), { mentionsRef: member.id, limit: 10 });
    expect(page.items).toHaveLength(0);
    await drain();
    expect(await readEvents()).toEqual([]);
    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBe(stale.getTime());
  });

  it('a read naming a session the caller does not own heartbeats nothing (the ownership guard)', async () => {
    // member reads carrying READER's session id: the principal does not own
    // the session, so on main the event was attributed but never counted as
    // activity, and no other path touched the row. The delivery touch keeps
    // exactly that judgment (attributedRequestActivity — the recorder's own).
    const { sessionId } = await workerSession(reader.id, 'Orla');
    await post(ctx(member.id), { body: 'seed' });
    const stale = new Date(Date.now() - 5 * 60_000);
    await db.session.update({ where: { id: sessionId }, data: { startedAt: stale, updatedAt: stale } });

    const page = await readTeam(ctx(member.id, { sessionId }));
    expect(page.items).toHaveLength(1);
    await drain();
    expect(await readEvents()).toEqual([]);
    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBe(stale.getTime());
  });

  it('a non-participant is refused and records nothing', async () => {
    await post(ctx(member.id), { body: 'seed' });
    // #3977 (V58): a user who may not do this act answers the absent-App
    // refusal (FORBIDDEN stays the impersonated-post / App-key-post refusal);
    // an AppMember at any role — the `reader` fixture — still reads, as a
    // participant. Refusals record nothing.
    await expectCode(readTeam(ctx(outsider.id)), 'APP_NOT_FOUND');
    await drain();
    expect(await readEvents()).toEqual([]);
  });

  it('a Channel the caller may not read is CHANNEL_NOT_FOUND, identically, and records nothing', async () => {
    await post(ctx(member.id), { body: 'seed' });
    const channel = await teamChannel();
    // An authenticated caller who is not a participant answers the same
    // CHANNEL_NOT_FOUND as a ref that never existed.
    await expectCode(
      Q.channelMessages({}, { channelRef: channel.id }, ctx(outsider.id)),
      'CHANNEL_NOT_FOUND',
    );
    await drain();
    expect(await readEvents()).toEqual([]);
  });

  it('an encrypted host with no session key is SESSION_EXPIRED, records nothing and touches no session', async () => {
    const msg = await post(ctx(member.id), { body: 'sealed' });
    const memoryId = await chatMemoryId();
    const key = generateDataKey();
    sessionKeyCache.set('tcu-5606', memoryId, key);
    await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: true } });
    const row = await db.node.findUniqueOrThrow({ where: { id: msg.nodeId } });
    const sealed = encryptNodeFieldsWithKey({ content: row.content, data: row.data }, key);
    await db.node.update({ where: { id: row.id }, data: { content: sealed.content ?? null, data: sealed.data as never } });
    sessionKeyCache.evict('tcu-5606');
    // The read CARRIES a session the touch would otherwise bump (a retired
    // worker's, so the #1540 keep-alive cannot mask the ordering): projection
    // stays BEFORE the touch (#1062), so a SESSION_EXPIRED read — one whose
    // transcript was never delivered — must leave the heartbeat unmoved.
    const { sessionId, stale } = await retiredStaleSession(member.id);
    try {
      await expectCode(readTeam(ctx(member.id, { sessionId })), 'SESSION_EXPIRED');
      await drain();
      expect(await readEvents()).toEqual([]);
      const session = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session.updatedAt!.getTime()).toBe(stale.getTime());
    } finally {
      sessionKeyCache.evict('tcu-5606');
    }
  });

  it('a chat read through an own live worker session still heartbeats it (liveness parity)', async () => {
    const { workerId, sessionId } = await workerSession(member.id);
    await post(ctx(member.id), { body: 'seed' });
    // Backdate so the bump below is new. NOT carrier-isolated: the worker is
    // live, so the #1540 keep-alive bumps alongside the delivery touch (on
    // main no less). The pin is parity — the session stays driven through the
    // read; the isolated carriers are the retired/workerless/App-key pins.
    const stale = new Date(Date.now() - 5 * 60_000);
    await db.session.update({ where: { id: sessionId }, data: { startedAt: stale, updatedAt: stale } });

    const page = await readTeam(ctx(member.id, { sessionId }));
    expect(page.items).toHaveLength(1);
    await drain();

    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBeGreaterThan(stale.getTime());
    const worker = await db.worker.findUniqueOrThrow({ where: { id: workerId } });
    await expect(resolvers.Worker.hasLiveSession(worker, {}, ctx(member.id))).resolves.toBe(true);
  });

  it('a chat read through a pure App-key principal still drives the App-owned live session (DY-1 parity)', async () => {
    // The one shape whose session liveness was carried ONLY by the read
    // events: `ownLiveSessionWorker` refuses a principal with no userId, so
    // on main the App key's attributed event was the single heartbeat. But
    // that carrier only ever existed on a DELIVERED page, and the team door
    // delivers nothing to this principal (`getAccessibleMemoryIds` hard-
    // isolates it to the session's scoped memories — pinned below). The
    // session's own scoped Channel is the real shape: on main its delivery
    // recorded the attributed event; here the delivery touch writes the
    // heartbeat instead. RED on main twice over (read events recorded,
    // nothing bumps updatedAt); `hasLiveSession` holds on BOTH trees (event
    // there, heartbeat here) — cor:agt:020:11 rule 3, a spec requirement.
    const { workerId, sessionId, channel } = await sessionScopedChannel(member.id);
    await sayIn(channel, 'for the key');
    const stale = new Date(Date.now() - 5 * 60_000);
    await db.session.update({ where: { id: sessionId }, data: { startedAt: stale, updatedAt: stale } });

    // A pure App key owns every session of its App (bindSession's rule), the
    // exact principal shape `X-Hadron-Session` + an App key produces.
    const page = await Q.channelMessages({}, { channelRef: channel.id }, ctx(undefined, { appId: app.id, sessionId, roles: [] }));
    expect(page.items).toHaveLength(1);
    await drain();
    expect(await readEvents()).toEqual([]);

    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBeGreaterThan(stale.getTime());
    const worker = await db.worker.findUniqueOrThrow({ where: { id: workerId } });
    await expect(resolvers.Worker.hasLiveSession(worker, {}, ctx(member.id))).resolves.toBe(true);
  });

  it('a LAPSED person-less App-key session RESUMES through the delivery touch (the DY-1 resume arm)', async () => {
    // Rook SEC10 P3-3: the resume arm of the delivery touch is unpinned, and
    // swapping `attributedRequestActivity` for `usageEventCountsAsActivity`
    // survived every pin above — they all use LIVE sessions, which the
    // activity check alone answers for, and the resume only arms on a lapsed
    // own session. Narrowing is fail-safe, so this pin must prove the arm is
    // REACHED: the one shape `reviveOwnLapsedSession` allows (the PERSON-LESS
    // session of the key's App on an UNHELD, unretired worker of that App,
    // nobody else live on it — `resumeDecision` refuses a user-bound one),
    // lapsed past the 24h idle window and short of dormancy (90 days), read
    // through a pure App key. The activity check says NO here, so losing the
    // resume arm leaves this session undrivable by any read. GREEN on main
    // (main resumed through the same judgment inside the event's recording);
    // the guard is the swap-mutant, not main.
    const { workerId, sessionId, channel } = await sessionScopedChannel(undefined);
    await sayIn(channel, 'resume me');
    const stale = new Date(Date.now() - 30 * 60 * 60_000); // lapsed: past the 24h idle window, well short of 90-day dormancy
    await db.session.update({ where: { id: sessionId }, data: { startedAt: stale, updatedAt: stale } });

    const page = await Q.channelMessages({}, { channelRef: channel.id }, ctx(undefined, { appId: app.id, sessionId, roles: [] }));
    expect(page.items).toHaveLength(1);
    await drain();
    expect(await readEvents()).toEqual([]);

    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBeGreaterThan(stale.getTime());
    const worker = await db.worker.findUniqueOrThrow({ where: { id: workerId } });
    await expect(resolvers.Worker.hasLiveSession(worker, {}, ctx(member.id))).resolves.toBe(true);
  });

  it('a mentions-filtered DELIVERY heartbeats the session (the mentions branch call site)', async () => {
    // The mentions branch has its own touch call site; every other positive
    // pin reads the plain branch, so deleting THAT call alone would pass them
    // all. Same isolation as the retired-worker pin: the #1540 keep-alive
    // cannot fire, so the bump can only come from the mentions delivery.
    // RED on main twice over (read events recorded, updatedAt never moves).
    const { sessionId, stale } = await retiredStaleSession(reader.id);
    await post(ctx(member.id), { body: `@${reader.handle} for you` });

    const page = await readTeam(ctx(reader.id, { sessionId }), { mentionsRef: reader.id, limit: 10 });
    expect(page.items).toHaveLength(1);
    await drain();
    expect(await readEvents()).toEqual([]);

    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBeGreaterThan(stale.getTime());
  });

  it('the team door delivers NOTHING to a pure App key carrying a session (isolation unchanged, so no carrier is lost)', async () => {
    // Corrects the premise this file first assumed: a session-bound App key
    // cannot read the TEAM chat at all (the session scope drops the team-space
    // fold), on main no less than here — an empty page recorded nothing there
    // either, so removing the recorder loses this shape nothing on this door.
    const { sessionId } = await sessionScopedChannel(member.id);
    await post(ctx(member.id), { body: 'team space only' });
    const stale = new Date(Date.now() - 5 * 60_000);
    await db.session.update({ where: { id: sessionId }, data: { startedAt: stale, updatedAt: stale } });

    const page = await readTeam(ctx(undefined, { appId: app.id, sessionId, roles: [] }));
    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
    await drain();
    expect(await readEvents()).toEqual([]);
    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBe(stale.getTime());
  });

  it('a USER read through a session whose worker is retired still heartbeats it (the #1540 keep-alive cannot)', async () => {
    // The WIDER-than-#1540 case: `ownLiveSessionWorker` matches only a live,
    // un-retired worker of the caller, so a retired (or rebound, or worker-
    // less) session got no keep-alive from `maybeAdvanceOwnChannelRead` — on
    // main the read event was its only heartbeat. The delivery touch carries
    // it (RED on main: events recorded and updatedAt never moves).
    const { sessionId, stale } = await retiredStaleSession(member.id);
    await post(ctx(member.id), { body: 'after the retirement' });

    const page = await readTeam(ctx(member.id, { sessionId }));
    expect(page.items).toHaveLength(1);
    await drain();
    expect(await readEvents()).toEqual([]);

    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBeGreaterThan(stale.getTime());
  });

  it('a USER read through a session with NO worker still heartbeats it (the keep-alive has nothing to touch)', async () => {
    // The production comment names this shape ("retired or rebound, or when
    // there is none") and only the retired one was pinned: a WORKERLESS
    // session (workerId null — a stint created without a casting) matches
    // nothing `ownLiveSessionWorker` can keep alive, so on main the read
    // event was its only heartbeat and here the delivery touch is the only
    // carrier. RED on main: events recorded and updatedAt never moves.
    const teamAgent = await db.appAgent.findFirstOrThrow({ where: { appId: app.id } });
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, appId: app.id, userId: member.id, agentId: teamAgent.agentId } });
    await post(ctx(member.id), { body: 'no worker to keep alive' });
    const stale = new Date(Date.now() - 5 * 60_000);
    await db.session.update({ where: { id: sessionId }, data: { startedAt: stale, updatedAt: stale } });

    const page = await readTeam(ctx(member.id, { sessionId }));
    expect(page.items).toHaveLength(1);
    await drain();
    expect(await readEvents()).toEqual([]);

    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.updatedAt!.getTime()).toBeGreaterThan(stale.getTime());
  });

  it('the stall clock measures from the READ, no earlier than on main (episode parity)', async () => {
    // A started task assigned to the worker 80 minutes ago; the only activity
    // since is the chat read below. On main it ended the no-progress episode
    // through the attributed read event; on this tree through the heartbeat
    // the read writes — the delivery touch, and the #1540 keep-alive beside it
    // (the worker is live, so either carrier stamps the same column) — at the
    // delivery's own instant either way, so the 60-minute window runs from the
    // READ and the alarm raises no earlier than on main.
    const { workerId, sessionId } = await workerSession(member.id);
    // #5915: a top-level task is a project and raises no no-progress alarm; this is ordinary work, so it sits under an umbrella.
    const umbrella = await db.agentTask.create({ data: { id: generateId(), appId: app.id, title: 'u5606 umbrella', status: 'backlog', ownerUserId: member.id, createdBy: member.id } });
    const task = await db.agentTask.create({
      data: {
        id: generateId(), appId: app.id, title: 'u5606 stall', status: 'started', parentTaskId: umbrella.id,
        ownerUserId: member.id,
        assigneeWorkerId: workerId, assignedAt: new Date(Date.now() - 80 * 60_000), startedAt: new Date(Date.now() - 80 * 60_000),
        createdBy: member.id,
      },
    });
    // Backdate the session's own stamps past the episode window, so ONLY the
    // read about to happen can be the in-window activity.
    const beforeEpisode = new Date(Date.now() - 81 * 60_000);
    await db.session.update({ where: { id: sessionId }, data: { startedAt: beforeEpisode, updatedAt: beforeEpisode } });
    await post(ctx(member.id), { body: 'keep the worker fresh' });

    const page = await readTeam(ctx(member.id, { sessionId }));
    expect(page.items).toHaveLength(1);
    await drain();

    const inputs = await loadStallInputs(db, { id: task.id }, new Date());
    expect(inputs).toHaveLength(1);
    const at = (minutes: number) => stallCandidates(inputs[0], effectiveWindows(null), new Date(Date.now() + minutes * 60_000));
    expect(at(59).filter((c) => c.rule === 'no-progress')).toEqual([]);
    const due = at(61).filter((c) => c.rule === 'no-progress');
    expect(due).toHaveLength(1);
    // The episode starts at the READ, not at the assignment 80 minutes ago.
    expect(due[0].episodeStart.getTime()).toBeGreaterThan(Date.now() - 5 * 60_000);
  });

  it('the portal AI-chat transcript cannot read chats:team (out of scope by the issue, and no door here)', async () => {
    await post(ctx(member.id), { body: 'not a chatbot transcript' });
    await expectCode(Q.chatHistory({}, { chatId: TEAM_CHAT_LOC }, ctx(member.id)), 'CHAT_NOT_FOUND');
    await drain();
    expect(await readEvents()).toEqual([]);
  });
});
