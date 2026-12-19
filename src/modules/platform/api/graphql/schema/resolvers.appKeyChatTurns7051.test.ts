/**
 * #7051 (QPX answered B, Holger 2026-12-16: "Yes, but only in chats kept in the App's shared memory"): the key of an
 * ORGANIZATION App, with no person signed in, takes turns (`sendChatMessage`, `processChatResponse`) in a chat kept in its
 * own App's shared memory that was started for a person it may act for. Nothing else opens: every other chat answers
 * CHAT_NOT_FOUND, a host key or a session-bound key keeps FORBIDDEN for every chatId, and the key gets no other write.
 *
 * Pins, red on main 65685c30ee (the turns answer FORBIDDEN for the key):
 *   - both turns succeed for a shared chat, and the messages carry `data.sentByApp = { appId, forUserId }` (no key id,
 *     no `createdBy`, no `authorUserId`); a message a signed-in person sends carries no mark;
 *   - a personal, private or group chat, another App's shared chat, a worker's memory, a session's memory and an unknown
 *     chatId all answer the same CHAT_NOT_FOUND, on both mutations;
 *   - a key that holds or once held `host:operate` and a session-bound key get FORBIDDEN for every chatId and write nothing;
 *   - a non-null `aiConfigChoice` is BAD_USER_INPUT and writes nothing;
 *   - a turn saves a memory-wide extracted field and no value about the person;
 *   - the key still cannot create a node in the shared memory, nor rename, summarize, delete or read a chat;
 *   - a person removed from the App is refused on the next turn; a personal App's key is as before.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { workerSlugBase } from '../../../lib/workerSlug.js';
import { appKeyChatLocFilter } from '../../../lib/chatLoc.js';
import { admitAppKeyChatTurn } from './appKeyChatTurn.js';


const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let org: { id: string; urn: string };
let ann: string, adminId: string;
let agent: { id: string; systemMemoryId: string };
let app: { id: string; urn: string };
let keyId: string;
let key: Context;
let sharedChat: string;
let sharedHome: string;

const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] } as Context);
const keyOf = (appId: string, appKeyId: string, extra: Partial<Context> = {}): Context => ({ db, appId, appKeyId, roles: [], ...extra } as Context);

const refusal = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: any) => e);
  expect(err, 'expected a refusal').not.toBeNull();
  return { code: err.extensions?.code ?? err.code, message: err.message as string };
};
const send = (c: Context, chatId: string, extra: Record<string, unknown> = {}) =>
  M.sendChatMessage({}, { chatId, userMessage: 'hi', ...extra }, c);
const respond = (c: Context, chatId: string, toolResponse: Record<string, unknown> = { message: 'ok', onTrack: true }) =>
  M.processChatResponse({}, { chatId, toolResponse }, c);
const writes = async () => ({ nodes: await db.node.count(), revisions: await db.nodeRevision.count() });
const messagesOf = (chatId: string) =>
  db.node.findMany({ where: { loc: { startsWith: `${chatId}:messages:` }, memoryId: sharedHome }, orderBy: { seq: 'asc' } }); // loc-scope-ok: scoped to the shared home just above

const seedFlow = async (memoryId: string) => {
  for (const row of [
    // `region` is declared memory-wide; `industry` is about the person.
    { loc: 'config', data: { agentExtractionSpec: [{ field: 'memory.region' }] } },
    { loc: 'conversations', data: {} },
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false, extractionSpec: [{ field: 'industry' }] } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts', data: {} },
    { loc: 'prompts:step', content: 'KEY TURN STAGE', data: {} },
  ]) {
    await db.node.upsert({
      where: { loc_memoryId: { loc: row.loc, memoryId } },
      update: { data: row.data as never, content: row.content ?? undefined },
      create: { id: generateId(), memoryId, loc: row.loc, name: row.loc.split(':').pop()!, nodeType: 'system', data: row.data as never, content: row.content ?? null },
    });
  }
};

/** A chat root a bare filter can find: the refusals are decided before anything of the chat is read. */
const plantChat = async (memoryId: string, tag: string) => {
  const loc = `chats:20261217000000-${tag}-flow`;
  await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'chat', data: { scope: 'shared', userId: ann, conversationName: 'flow', stageName: 'step' } as never } });
  return loc;
};

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-7051', urn: 'org-7051' } });
  adminId = (await db.user.create({ data: { githubId: 70510, githubUsername: 'admin-7051', roles: ['ADMIN'] } })).id;
  ann = (await db.user.create({ data: { githubId: 70511, githubUsername: 'ann-7051', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: adminId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: ann, role: 'CONTRIBUTOR' } });
  const created = await M.createAgent({}, { orgRef: org.id, name: 'turns-agent', visibility: 'ORGANIZATION' }, { db, roles: ['ADMIN'], userId: adminId });
  agent = created;
  await seedFlow(created.systemMemoryId);
  const made = await createDbAppWithKey(db, 'team7051', org.id);
  app = made.app; keyId = made.appKey.id;
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: ann, role: 'member' } });
  await serveEveryAgent(db);
  key = keyOf(app.id, keyId);
  sharedChat = (await M.startChat({}, { agentRef: agent.id, userId: ann, scope: 'shared', conversationName: 'flow' }, key)).chatId;
  sharedHome = (await db.memory.findFirstOrThrow({ where: { appId: app.id, class: 'app', userMemoryOfAgentId: null } })).id;
});

describe('#7051 the key takes turns in a shared chat of its own App, started for a person it may act for', () => {
  it('sendChatMessage and processChatResponse succeed, and each message is marked as the App\'s act for the person', async () => {
    const sent = await send(key, sharedChat);
    expect(sent.systemMessage).toContain('KEY TURN STAGE');
    await respond(key, sharedChat);
    const rows = await messagesOf(sharedChat);
    expect(rows.map((r) => (r.data as any).role)).toEqual(['user', 'assistant']);
    for (const row of rows) {
      expect((row.data as any).sentByApp).toEqual({ appId: app.id, forUserId: ann });
      // No key id in what the App's participants can read, and the person is not made the author.
      expect(JSON.stringify(row.data)).not.toContain(keyId);
      expect(row.createdBy).toBeNull();
      expect((row.data as any).authorUserId).toBeUndefined();
    }
  });

  it('a chat the person started with her own token is admitted too, and her own messages carry no mark', async () => {
    const hers = (await M.startChat({}, { agentRef: agent.id, scope: 'shared', appRef: app.id, conversationName: 'flow' }, asUser(ann))).chatId;
    await send(asUser(ann), hers);
    await send(key, hers);
    await respond(key, hers);
    const rows = await messagesOf(hers);
    const marks = rows.map((r) => (r.data as any).sentByApp ?? null);
    expect(marks[0]).toBeNull();
    expect(marks.slice(1)).toEqual([{ appId: app.id, forUserId: ann }, { appId: app.id, forUserId: ann }]);
    expect(rows[0].createdBy).toBe(ann);
  });

  it('chatHistory shows the mark and stays out of the key\'s reach', async () => {
    await send(key, sharedChat);
    const history = await Q.chatHistory({}, { chatId: sharedChat }, asUser(ann));
    expect(history[0].sentByApp).toEqual({ appId: app.id, forUserId: ann });
    await refusal(Q.chatHistory({}, { chatId: sharedChat }, key)); // the key is not admitted to a transcript read (UNAUTHENTICATED today)
  });
});

describe('#7051 every other chat, and a chat that does not exist, is CHAT_NOT_FOUND', () => {
  it('a personal, private and group chat, another App\'s shared chat, a worker\'s memory, a session\'s memory and an unknown id', async () => {
    const mk = (data: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), name: `m-${generateId().slice(-6)}`, urn: `org-7051:m-${generateId().slice(-8)}`, organizationId: org.id, ...data } as never });
    const personal = await mk({ class: 'personal', userId: ann, appId: app.id, userMemoryOfAgentId: agent.id, createdBy: ann });
    const priv = await mk({ class: 'private', userId: ann, appId: app.id, userMemoryOfAgentId: agent.id, createdBy: ann });
    const group = await mk({ class: 'group', createdBy: ann });
    const other = await createDbAppWithKey(db, 'other7051', org.id);
    const otherShared = await mk({ class: 'app', appId: other.app.id });
    const workerHome = await mk({ class: 'app', appId: app.id });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Iris', slug: workerSlugBase('Iris'), memoryId: workerHome.id } });
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    const chats = {
      personal: await plantChat(personal.id, 'a'),
      private: await plantChat(priv.id, 'b'),
      group: await plantChat(group.id, 'c'),
      otherApp: await plantChat(otherShared.id, 'd'),
      worker: await plantChat(workerHome.id, 'e'),
      session: await plantChat(session.memoryId, 'f'),
      unknown: 'chats:20261217000000-nope-flow',
    };
    const before = await writes();
    const answers = new Set<string>();
    for (const [name, chatId] of Object.entries(chats)) {
      for (const call of [() => send(key, chatId), () => respond(key, chatId)]) {
        const r = await refusal(call());
        expect({ name, code: r.code }).toEqual({ name, code: 'CHAT_NOT_FOUND' });
        answers.add(JSON.stringify(r));
      }
    }
    expect(answers.size).toBe(1);
    expect(await writes()).toEqual(before);
  });
});

describe('#7051 who the key is', () => {
  it('a key that holds, or once held, host:operate is FORBIDDEN for a shared chat and for an unknown id, and writes nothing', async () => {
    const scope = await db.appKeyScope.create({ data: { id: generateId(), appKeyId: keyId, scope: 'host:operate', grantedByUserId: adminId, hostId: 'orca1' } });
    for (const phase of ['live', 'revoked']) {
      if (phase === 'revoked') await db.appKeyScope.update({ where: { id: scope.id }, data: { revokedAt: new Date(), revokedByUserId: adminId } });
      const before = await writes();
      for (const chatId of [sharedChat, 'chats:20261217000000-nope-flow']) {
        for (const call of [() => send(key, chatId), () => respond(key, chatId)]) {
          expect({ phase, code: (await refusal(call())).code }).toEqual({ phase, code: 'FORBIDDEN' });
        }
      }
      expect(await writes()).toEqual(before);
    }
  });

  it('a session-bound key is FORBIDDEN for a shared chat and for an unknown id', async () => {
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    const bound = keyOf(app.id, keyId, { sessionId: session.id });
    const before = await writes();
    for (const chatId of [sharedChat, 'chats:20261217000000-nope-flow']) {
      for (const call of [() => send(bound, chatId), () => respond(bound, chatId)]) {
        expect((await refusal(call())).code).toBe('FORBIDDEN');
      }
    }
    expect(await writes()).toEqual(before);
  });

  it('a personal App\'s key is as before: it takes no turn as a key', async () => {
    const owner = await db.user.create({ data: { githubId: 70512, githubUsername: 'owner-7051', roles: ['READER'] } });
    const rawKey = `hdr_app_${generateId()}`;
    const solo = await db.app.create({ data: { id: generateId(), name: 'solo', urn: `${owner.id}:solo`, ownerUserId: owner.id } as never });
    const soloKey = await db.appKey.create({ data: { id: generateId(), appId: solo.id, keyHash: `h-${rawKey}`, keyPreview: 'x' } as never });
    const r = await refusal(send(keyOf(solo.id, soloKey.id), sharedChat));
    expect(r.code).toBe('FORBIDDEN');
  });

  it('a person removed from the App is refused on the next turn, and nothing is written', async () => {
    await send(key, sharedChat);
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: ann } } });
    const before = await writes();
    for (const call of [() => send(key, sharedChat), () => respond(key, sharedChat)]) {
      expect((await refusal(call())).code).toBe('CHAT_NOT_FOUND');
    }
    expect(await writes()).toEqual(before);
  });
});

describe('#7051 what a turn may carry and write', () => {
  it('a non-null aiConfigChoice from the key is BAD_USER_INPUT and writes nothing', async () => {
    const before = await writes();
    const r = await refusal(send(key, sharedChat, { aiConfigChoice: 'anything' }));
    expect(r.code).toBe('BAD_USER_INPUT');
    expect(await writes()).toEqual(before);
  });

  it('extraction saves the memory-wide field and no value about the person', async () => {
    await respond(key, sharedChat, { message: 'ok', data: { industry: 'farming', region: 'north' }, onTrack: true });
    const home = sharedHome;
    const data = (await db.node.findFirstOrThrow({ where: { memoryId: home, loc: 'data' } })).data as Record<string, any>;
    expect(data.region).toBe('north');
    expect(JSON.stringify(data)).not.toContain('farming');
    expect(data.users?.[ann]).toBeUndefined();
  });

  it('the key still cannot create a node in the shared memory, nor rename, summarize or delete the chat', async () => {
    const home = sharedHome;
    const before = await writes();
    await refusal(M.createNode({}, { input: { memoryRef: home, loc: 'note', name: 'Note', content: 'x' } }, key));
    await refusal(M.updateChatTitle({}, { chatId: sharedChat, title: 'renamed' }, key));
    await refusal(M.saveChatSummary({}, { chatId: sharedChat, summary: 'sum' }, key));
    await refusal(M.deleteChat({}, { chatId: sharedChat }, key));
    expect(await writes()).toEqual(before);
    expect((await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome } })).deletedAt).toBeNull();
  });
});

describe('#7051 each layer of the admission holds on its own', () => {
  const mkMemory = (data: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), name: `m-${generateId().slice(-6)}`, urn: `org-7051:m-${generateId().slice(-8)}`, organizationId: org.id, ...data } as never });

  it('a revoked key is FORBIDDEN even when the request reached the resolver', async () => {
    await db.appKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    for (const call of [() => send(key, sharedChat), () => respond(key, sharedChat)]) expect((await refusal(call())).code).toBe('FORBIDDEN');
  });

  it('the row filter alone matches the shared chat and no worker, session or other-tenant chat', async () => {
    const worker = await mkMemory({ class: 'app', appId: app.id });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Iris', slug: workerSlugBase('Iris'), memoryId: worker.id } });
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    const planted = {
      worker: await plantChat(worker.id, 'w'), session: await plantChat(session.memoryId, 's'),
    };
    const tenant = { id: app.id, organizationId: org.id };
    for (const [name, chatId] of Object.entries(planted)) {
      expect({ name, rows: await db.node.count({ where: appKeyChatLocFilter(chatId, tenant) }) }).toEqual({ name, rows: 0 });
    }
    expect(await db.node.count({ where: appKeyChatLocFilter(sharedChat, tenant) })).toBe(1);
    expect(await db.node.count({ where: appKeyChatLocFilter(sharedChat, { id: app.id, organizationId: generateId() }) })).toBe(0);
  });

  it('the admission alone refuses a chat that is not in the App\'s team space, whatever found it', async () => {
    const worker = await mkMemory({ class: 'app', appId: app.id });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Mave', slug: workerSlugBase('Mave'), memoryId: worker.id } });
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    for (const [name, memoryId] of [['worker', worker.id], ['session', session.memoryId]] as const) {
      const chat = await db.node.findFirstOrThrow({ where: { loc: await plantChat(memoryId, `x${name}`), memoryId } });
      expect({ name, code: (await refusal(admitAppKeyChatTurn(key, chat))).code }).toEqual({ name, code: 'CHAT_NOT_FOUND' });
    }
    const hers = await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome } });
    await expect(admitAppKeyChatTurn(key, hers)).resolves.toEqual({ appId: app.id, forUserId: ann });
  });
});
