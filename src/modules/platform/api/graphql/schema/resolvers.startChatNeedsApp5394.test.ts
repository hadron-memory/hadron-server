/**
 * #5394 PR 1 (hrn:node:hadronmemory.com:specs:cor:cht:010:02; Holger 2026-11-27, decisions:2026-11-27-holger-rulings-to-victor-
 * startchat-needs-app item 3): "startChat needs to know which app supplies the chatbot logic and saves the chat. If the
 * credentials name that app, great. If not, the global --app can be used to specify the app. If the app is not identified,
 * startChat should fail loudly. No hunting for a possible match searching for an app."
 *
 * The App is the credential's (`ctx.appId`) or the one the request names (`appRef`); nothing else. Pins, red on main 13cd1c30:
 *   - no App identified: CHAT_APP_NOT_IDENTIFIED on both scopes, before the Agent gate (an unknown Agent gets it too),
 *     with no memory, node or subscription written;
 *   - a named App is the App: no search picks another one, and an existing home of another App is not reused;
 *   - a named App the caller does not take part in reads exactly like an App that does not exist;
 *   - a named App that differs from the credential's is refused the same way;
 *   - a shared chat runs under the identified App, including an App credential (SHARED_CHAT_NOT_AVAILABLE_FOR_APP_SESSIONS
 *     is retired);
 *   - the no-App knowledge home is never provisioned or reused again: an Agent manager naming an App that does not
 *     install the Agent gets the unknown-Agent refusal, as any other caller does.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
let orgId: string, orgUrn: string, agentId: string, appA: string, appB: string, appAUrn: string, appBUrn: string;
let ann: string, adminId: string, outsiderApp: string;
const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra } as Context);
const adminCtx = (extra: Partial<Context> = {}): Context => ({ db, userId: adminId, roles: ['ADMIN'], ...extra } as Context);

const seedFlow = async (memoryId: string) => {
  for (const row of [
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts:step', content: 'NEEDS APP STAGE', data: {} },
  ]) await db.node.create({ data: { memoryId, name: row.loc, nodeType: 'system', ...row } });
};

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Needs app', urn: 'chat5394.test' } });
  orgId = org.id; orgUrn = org.urn;
  adminId = (await db.user.create({ data: { handle: 'admin5394' } })).id;
  ann = (await db.user.create({ data: { handle: 'ann5394' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: ann, role: 'READER' } });
  const agent = await M.createAgent({}, { orgRef: orgId, name: 'Needs app agent', visibility: 'ORGANIZATION' }, adminCtx());
  agentId = agent.id;
  await seedFlow(agent.systemMemoryId);
  // Two Apps install the Agent and ann belongs to both. B gets the larger id, so main's search (id order) picks A.
  const made = [];
  for (const slug of ['tutor-one', 'tutor-two']) made.push(await db.app.create({ data: { name: slug, urn: `${orgUrn}:${slug}`, organizationId: orgId } }));
  made.sort((x, y) => (x.id < y.id ? -1 : 1));
  [appA, appB] = [made[0].id, made[1].id];
  [appAUrn, appBUrn] = [made[0].urn, made[1].urn];
  for (const app of [appA, appB]) {
    await db.appAgent.create({ data: { appId: app, agentId } });
    await db.appMember.create({ data: { appId: app, userId: ann, role: 'member' } });
  }
  // An App of the same org that installs the Agent, which ann has no part in (she is only an org READER).
  outsiderApp = (await db.app.create({ data: { name: 'Other', urn: `${orgUrn}:other`, organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId: outsiderApp, agentId } });
  await serveEveryAgent(db);
});

const counts = async () => ({
  memories: await db.memory.count(),
  nodes: await db.node.count(),
  subscriptions: await db.agentSubscription.count(),
});
const homeOf = async (chatId: string) => (await chatNodeByLocOrThrow(db, chatId)).memoryId as string;
const refusal = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: any) => e);
  expect(err, 'expected a refusal').not.toBeNull();
  return { code: err.extensions?.code ?? err.code, message: err.message as string };
};

describe('#5394 no App identified: CHAT_APP_NOT_IDENTIFIED, loudly, before anything else', () => {
  it('private: a person with no App named is refused, although two of her Apps install the Agent; nothing is written', async () => {
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow' }, as(ann)));
    expect(r.code).toBe('CHAT_APP_NOT_IDENTIFIED');
    expect(r.message).toMatch(/--app/);
    expect(await counts()).toEqual(before);
  });

  it('shared: a person with no App named is refused, although she is an AppMember of an App that installs it; nothing is written', async () => {
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared' }, as(ann)));
    expect(r.code).toBe('CHAT_APP_NOT_IDENTIFIED');
    expect(await counts()).toEqual(before);
  });

  it('the refusal comes before the Agent gate: an unknown Agent and a known one get the same answer', async () => {
    const known = await refusal(M.startChat({}, { agentRef: agentId }, as(ann)));
    const unknown = await refusal(M.startChat({}, { agentRef: 'hrn:agent:chat5394.test:nobody' }, as(ann)));
    const malformed = await refusal(M.startChat({}, { agentRef: 'not a ref' }, as(ann)));
    expect(unknown).toEqual(known);
    expect(malformed).toEqual(known);
  });

  it('an Agent manager gets no no-App knowledge home: refused, and no memory is provisioned', async () => {
    const solo = await M.createAgent({}, { orgRef: orgId, name: 'Solo agent', visibility: 'ORGANIZATION' }, adminCtx());
    await seedFlow(solo.systemMemoryId);
    await serveEveryAgent(db);
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: solo.id, conversationName: 'flow' }, adminCtx()));
    expect(r.code).toBe('CHAT_APP_NOT_IDENTIFIED');
    expect(await counts()).toEqual(before);
  });
});

describe('#5394 the named App is the App: no search', () => {
  it('a named App whose install has no live licence is refused like an unknown Agent; no other App is tried, nothing is written', async () => {
    // A foreign org's App installs the Agent with no activated AgentOrgGrant: installed, not licensed. ann is its member,
    // and appA (licensed, hers) stays available, which a search would have picked.
    const foreign = await db.organization.create({ data: { name: 'Foreign', urn: 'foreign5394.test' } });
    const unlicensed = (await db.app.create({ data: { name: 'Unlicensed', urn: `${foreign.urn}:app`, organizationId: foreign.id } })).id;
    await db.appAgent.create({ data: { appId: unlicensed, agentId } });
    await db.appMember.create({ data: { appId: unlicensed, userId: ann, role: 'member' } });
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: unlicensed }, as(ann)));
    const notHers = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: outsiderApp }, as(ann)));
    expect(r.code).toBe('AGENT_NOT_FOUND');
    expect(r).toEqual(notHers);
    expect(await counts()).toEqual(before);
  });

  it('appRef names the App whose personal home is used, never the first App a search finds', async () => {
    const started = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appB }, as(ann));
    const row = await db.memory.findUniqueOrThrow({ where: { id: await homeOf(started.chatId) } });
    expect({ class: row.class, userId: row.userId, appId: row.appId }).toEqual({ class: 'personal', userId: ann, appId: appB });
  });

  it('appRef accepts the App URN', async () => {
    const started = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appBUrn }, as(ann));
    expect((await db.memory.findUniqueOrThrow({ where: { id: await homeOf(started.chatId) } })).appId).toBe(appB);
  });

  it('an existing home of another App is not reused for the identified App', async () => {
    const inA = await homeOf((await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appAUrn }, as(ann))).chatId);
    expect((await db.memory.findUniqueOrThrow({ where: { id: inA } })).appId).toBe(appA);
    const inB = await homeOf((await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appB }, as(ann))).chatId);
    expect(inB).not.toBe(inA);
    expect((await db.memory.findUniqueOrThrow({ where: { id: inB } })).appId).toBe(appB);
    // and A's home is found again for A
    expect(await homeOf((await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appA }, as(ann))).chatId)).toBe(inA);
  });

  it('a stamped no-App knowledge home is never reused, even with an App identified', async () => {
    const legacy = await db.memory.create({ data: {
      organizationId: orgId, urn: `${orgUrn}:legacy-holding`, name: 'legacy', class: 'knowledge', visibility: 'ORGANIZATION',
      userMemoryOfAgentId: agentId, createdBy: ann,
    } });
    const home = await homeOf((await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appA }, as(ann))).chatId);
    expect(home).not.toBe(legacy.id);
    expect((await db.memory.findUniqueOrThrow({ where: { id: home } })).appId).toBe(appA);
  });

  it('an Agent manager naming an App that does not install the Agent gets the unknown-Agent refusal, and no knowledge home', async () => {
    const solo = await M.createAgent({}, { orgRef: orgId, name: 'Solo agent', visibility: 'ORGANIZATION' }, adminCtx());
    await seedFlow(solo.systemMemoryId);
    await serveEveryAgent(db);
    await db.appMember.create({ data: { appId: appA, userId: adminId, role: 'member' } });
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: solo.id, conversationName: 'flow', appRef: appA }, adminCtx()));
    expect(r.code).toBe('AGENT_NOT_FOUND');
    expect(await counts()).toEqual(before);
  });
});

// Gate amendment (Xan, team chat #154443, condition 3): a named App the caller cannot take part in, or that does not exist,
// answers byte-identically with the participation refusal (no App-existence oracle), not CHAT_APP_NOT_IDENTIFIED.
describe('#5394 a named App the caller cannot use answers the participation refusal, and says nothing about the App', () => {
  it('private: an App she takes no part in reads exactly like an App that does not exist; nothing is written', async () => {
    const before = await counts();
    const foreign = await refusal(M.startChat({}, { agentRef: agentId, appRef: outsiderApp }, as(ann)));
    const missing = await refusal(M.startChat({}, { agentRef: agentId, appRef: `${orgUrn}:nothing` }, as(ann)));
    const missingId = await refusal(M.startChat({}, { agentRef: agentId, appRef: '01a21c9fc8347fd79b5ed7a483b75c91' }, as(ann)));
    const malformed = await refusal(M.startChat({}, { agentRef: agentId, appRef: 'not a ref' }, as(ann)));
    expect(foreign).toEqual({ code: 'AGENT_NOT_FOUND', message: 'AGENT_NOT_FOUND: nothing found for the given ref.' });
    expect(missing).toEqual(foreign);
    expect(missingId).toEqual(foreign);
    expect(malformed).toEqual(foreign);
    expect(await counts()).toEqual(before);
  });

  it('shared: the same, with the shared participation refusal', async () => {
    const before = await counts();
    const foreign = await refusal(M.startChat({}, { agentRef: agentId, scope: 'shared', appRef: outsiderApp }, as(ann)));
    const missing = await refusal(M.startChat({}, { agentRef: agentId, scope: 'shared', appRef: `${orgUrn}:nothing` }, as(ann)));
    const malformed = await refusal(M.startChat({}, { agentRef: agentId, scope: 'shared', appRef: 'not a ref' }, as(ann)));
    expect(foreign.code).toBe('SHARED_CHAT_REQUIRES_APP_CONTEXT');
    expect(missing).toEqual(foreign);
    expect(malformed).toEqual(foreign);
    expect(await counts()).toEqual(before);
  });

  it('an appRef that differs from the credential\'s App is refused the same way', async () => {
    const r = await refusal(M.startChat({}, { agentRef: agentId, appRef: appB }, as(ann, { appId: appA })));
    expect(r.code).toBe('CHAT_APP_NOT_IDENTIFIED');
    // naming the credential's own App is fine, by id or by URN
    const ok = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appA }, as(ann, { appId: appA }));
    expect((await db.memory.findUniqueOrThrow({ where: { id: await homeOf(ok.chatId) } })).appId).toBe(appA);
    const byUrn = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appAUrn }, as(ann, { appId: appA }));
    expect((await db.memory.findUniqueOrThrow({ where: { id: await homeOf(byUrn.chatId) } })).appId).toBe(appA);
    // and another App's URN is refused like its id
    const otherUrn = await refusal(M.startChat({}, { agentRef: agentId, appRef: appBUrn }, as(ann, { appId: appA })));
    expect(otherUrn).toEqual(r);
  });
});

describe('#5394 shared chats run under the identified App', () => {
  it('a credential carrying an App now starts a shared chat in that App (SHARED_CHAT_NOT_AVAILABLE_FOR_APP_SESSIONS is retired)', async () => {
    const started = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared' }, as(ann, { appId: appB }));
    const row = await db.memory.findUniqueOrThrow({ where: { id: await homeOf(started.chatId) } });
    expect({ class: row.class, appId: row.appId }).toEqual({ class: 'app', appId: appB });
  });

  it('a person naming the App starts the shared chat in that App, not the first one a search finds', async () => {
    const started = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', appRef: appB }, as(ann));
    expect((await db.memory.findUniqueOrThrow({ where: { id: await homeOf(started.chatId) } })).appId).toBe(appB);
  });

  it('a pure App-key session starts a shared chat for its session user in its App', async () => {
    const appKey = (sessionId?: string) => ({ db, appId: appB, roles: [], ...(sessionId ? { sessionId } : {}) }) as unknown as Context;
    await db.app.update({ where: { id: appB }, data: { createUserPermission: 'EXPLICIT' } });
    await M.createAppUser({}, { externalId: 'ext-5394' }, appKey());
    const session = await M.startAgentSession({}, { agentRef: agentId, externalUserId: 'ext-5394' }, appKey());
    const sessionId: string = session.sessionId ?? session.session?.id ?? session.id;
    const started = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared' }, appKey(sessionId));
    const row = await db.memory.findUniqueOrThrow({ where: { id: await homeOf(started.chatId) } });
    expect({ class: row.class, appId: row.appId }).toEqual({ class: 'app', appId: appB });
  });

  // #5407 review (Gravitus BLIND P2-1): the App-key shared leg's only person check is appKeyMayActFor, run before the
  // target is chosen (resolvers.mutation.chat.ts, "acts only for a live AppMember of THAT App"). These pin its refusals.
  it('an App key naming a user it may not act for gets no shared chat, with or without a session; nothing is written', async () => {
    const appKey = (sessionId?: string) => ({ db, appId: appB, roles: [], ...(sessionId ? { sessionId } : {}) }) as unknown as Context;
    // adminId is an org ADMIN but no AppMember of appB and not a user appB minted.
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', userId: adminId }, appKey()));
    expect(r.code).toBe('USER_NOT_FOUND');
    expect(await counts()).toEqual(before);
    // A session-bound key acts only for its session's user, even for a member of its App (ann is one).
    await db.app.update({ where: { id: appB }, data: { createUserPermission: 'EXPLICIT' } });
    await M.createAppUser({}, { externalId: 'ext-5394-b' }, appKey());
    const session = await M.startAgentSession({}, { agentRef: agentId, externalUserId: 'ext-5394-b' }, appKey());
    const sessionId: string = session.sessionId ?? session.session?.id ?? session.id;
    const mid = await counts();
    const s = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', userId: ann }, appKey(sessionId)));
    expect(s.code).toBe('USER_NOT_FOUND');
    expect(await counts()).toEqual(mid);
  });

  it('a pure App key with no person to start it for is refused the shared chat; nothing is written', async () => {
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared' }, { db, appId: appB, roles: [] } as unknown as Context));
    expect(r.code).toBe('SHARED_CHAT_REQUIRES_APP_CONTEXT');
    expect(await counts()).toEqual(before);
  });

  // #5407 review (Riana SEC10 P3 1): an org CONTRIBUTOR takes part in every App of the org, so the App is identified for
  // her, but a shared chat needs her AppMember row in THAT App (the userId filter on the AppMember lookup).
  it('an org CONTRIBUTOR who is no member of the App starts a private chat there but is refused the shared one', async () => {
    const cora = (await db.user.create({ data: { handle: 'cora5394' } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: cora, role: 'CONTRIBUTOR' } });
    // The App has a member (the admin), so a lookup that dropped the userId filter would find a row and admit her.
    await db.appMember.create({ data: { appId: outsiderApp, userId: adminId, role: 'member' } });
    const priv = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: outsiderApp }, as(cora));
    expect((await db.memory.findUniqueOrThrow({ where: { id: await homeOf(priv.chatId) } })).appId).toBe(outsiderApp);
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', appRef: outsiderApp }, as(cora)));
    expect(r.code).toBe('SHARED_CHAT_REQUIRES_APP_CONTEXT');
    expect(await counts()).toEqual(before);
  });

  // #5407 review (Riana SEC10 P3 3): the shared path's own licence check.
  it('a shared start in an App she is a member of whose install has no live licence is refused; nothing is written', async () => {
    const foreign = await db.organization.create({ data: { name: 'Foreign shared', urn: 'foreignshared5394.test' } });
    const unlicensed = (await db.app.create({ data: { name: 'Unlicensed', urn: `${foreign.urn}:app`, organizationId: foreign.id } })).id;
    await db.appAgent.create({ data: { appId: unlicensed, agentId } });
    await db.appMember.create({ data: { appId: unlicensed, userId: ann, role: 'member' } });
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', appRef: unlicensed }, as(ann)));
    expect(r.code).toBe('SHARED_CHAT_REQUIRES_APP_CONTEXT');
    expect(await counts()).toEqual(before);
  });

  it('a shared start naming an App she is a member of that does not install the Agent keeps its existing refusal', async () => {
    const bare = await db.app.create({ data: { name: 'Bare', urn: `${orgUrn}:bare`, organizationId: orgId } });
    await db.appMember.create({ data: { appId: bare.id, userId: ann, role: 'member' } });
    const before = await counts();
    const r = await refusal(M.startChat({}, { agentRef: agentId, scope: 'shared', appRef: bare.id }, as(ann)));
    expect(r.code).toBe('SHARED_CHAT_REQUIRES_APP_CONTEXT');
    expect(await counts()).toEqual(before);
  });
});

// #5430 (#5407 local review P3-1): appKeyMayActFor admits two kinds of shared starter for a pure App key, a live AppMember
// of its App and a user that App minted (createAppUser, User.externalAppId), who today has no AppMember row. These pin
// the second kind's shared start: its home, and that the App's members list it (hrn:node:hadronmemory.com:specs:cor:acl:030:01:
// the creator is provenance, not a gate). Whether the minted user reads it back is deliberately unpinned, in either
// direction, pending the ruling on trusted or certified Apps (hrn:node:hadronmemory.com:specs:cor:dmo:050:04).
// Every test starts from the file's beforeEach (cleanDb, fresh org and Apps), so the createUserPermission set here never
// reaches another test.
describe('#5430 a shared chat an App key starts for a user its App minted', () => {
  const appKey = (appId: string, sessionId?: string) => ({ db, appId, roles: [], ...(sessionId ? { sessionId } : {}) }) as unknown as Context;
  const mint = async (appId: string, externalId: string) => {
    await db.app.update({ where: { id: appId }, data: { createUserPermission: 'EXPLICIT' } });
    const user = await M.createAppUser({}, { externalId }, appKey(appId));
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { id: true, externalAppId: true, externalId: true } });
    expect(row).toEqual({ id: user.id, externalAppId: appId, externalId });
    return user.id as string;
  };
  const noAppMember = async (userId: string) =>
    expect(await db.appMember.findUnique({ where: { appId_userId: { appId: appB, userId } } })).toBeNull();
  const mintedStart = async (via: 'session' | 'userId') => {
    const minted = await mint(appB, `ext-5430-${via}`);
    // The premise: the App minted this user and wrote no AppMember row for it.
    await noAppMember(minted);
    let started;
    if (via === 'userId') {
      started = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', userId: minted }, appKey(appB));
    } else {
      const session = await M.startAgentSession({}, { agentRef: agentId, externalUserId: `ext-5430-${via}` }, appKey(appB));
      expect(session.userId).toBe(minted);
      started = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared' }, appKey(appB, session.id));
    }
    // Still no AppMember row after the start: the start admitted the minted user as such, not as a member.
    await noAppMember(minted);
    const root = await chatNodeByLocOrThrow(db, started.chatId);
    // The chat records the minted user as its starter (startChat's data.userId), in the shared tier.
    expect({ userId: (root.data as any)?.userId, scope: (root.data as any)?.scope }).toEqual({ userId: minted, scope: 'shared' });
    return { minted, started, root };
  };

  for (const via of ['session', 'userId'] as const) {
    it(`home: the chat lives in the App's own shared app-class memory (key ${via === 'session' ? 'bound to the minted user\'s session' : 'naming the minted user by userId'})`, async () => {
      const { root } = await mintedStart(via);
      const home = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId as string } });
      expect({ class: home.class, appId: home.appId, ownerUserId: home.ownerUserId, userId: home.userId })
        .toEqual({ class: 'app', appId: appB, ownerUserId: null, userId: null });
      // The same memory a member's shared start in that App uses: one shared home per App, not one per starter.
      const memberStart = await M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', appRef: appB }, as(ann));
      expect(await homeOf(memberStart.chatId)).toBe(home.id);
    });

    it(`listing: an AppMember of the App sees the chat in myChats and myChatsPage (key ${via === 'session' ? 'bound to a session' : 'naming by userId'})`, async () => {
      const { root } = await mintedStart(via);
      const Q = resolvers.Query as any;
      const listed = await Q.myChats({}, { agentRef: agentId }, as(ann));
      expect(listed.map((c: { loc: string }) => c.loc)).toContain(root.loc);
      const page = await Q.myChatsPage({}, { agentRef: agentId }, as(ann));
      expect(page.items.map((c: { loc: string }) => c.loc)).toContain(root.loc);
    });
  }

  // The SDL comment's other branch: a user the key may not act for gets the unknown-user refusal and no chat.
  it('a key of appB naming a user another App minted, or a deleted minted user, is refused USER_NOT_FOUND; nothing is written', async () => {
    const otherAppsUser = await mint(appA, 'ext-5430-other');
    const deleted = await mint(appB, 'ext-5430-gone');
    await db.user.update({ where: { id: deleted }, data: { deletedAt: new Date() } });
    const before = await counts();
    for (const userId of [otherAppsUser, deleted]) {
      const r = await refusal(M.startChat({}, { agentRef: agentId, conversationName: 'flow', scope: 'shared', userId }, appKey(appB)));
      expect(r.code).toBe('USER_NOT_FOUND');
    }
    expect(await counts()).toEqual(before);
  });
});

// #5407 review (Bindi P3): the #5168 ref-echo harness fills only required arguments, so with no appRef its startChat
// probes now stop at CHAT_APP_NOT_IDENTIFIED. This keeps its agentRef and userId cover on the same wire (formatGraphQLError):
// past identification, a malformed or unknown ref is still never quoted back.
describe('#5394 past identification, a bad agentRef or userId is still not echoed on the wire (#5168)', () => {
  it('agentRef (App named) and userId (App key) refusals carry no canary', async () => {
    const api = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    const canary = 'hdr_user_CANARY_5394_0123456789abcdef';
    const wire = async (variables: Record<string, unknown>, contextValue: Context) => {
      const r = await api.executeOperation({
        query: 'mutation($agentRef: ID!, $appRef: ID, $userId: ID) { startChat(agentRef: $agentRef, conversationName: "flow", appRef: $appRef, userId: $userId) { chatId } }',
        variables,
      }, { contextValue });
      const errors = r.body.kind === 'single' ? r.body.singleResult.errors ?? [] : [];
      expect(errors.length, 'expected a refusal').toBeGreaterThan(0);
      return errors[0];
    };
    for (const v of [canary, `  ${canary}  `, `${orgUrn}:canary-5394-unknown`]) {
      const a = await wire({ agentRef: v, appRef: appA }, as(ann));
      const u = await wire({ agentRef: agentId, userId: v }, { db, appId: appB, roles: [] } as unknown as Context);
      for (const e of [a, u]) {
        expect(e.extensions?.code).not.toBe('CHAT_APP_NOT_IDENTIFIED');
        expect(JSON.stringify({ message: e.message, extensions: e.extensions })).not.toMatch(/canary[_-]5394/i);
      }
    }
  });
});

describe('#5394 the GraphQL surface', () => {
  it('startChat takes appRef and the refusal reaches the wire with its code', async () => {
    const api = new ApolloServer<Context>({ typeDefs, resolvers });
    const exec = async (variables: Record<string, unknown>) => {
      const r = await api.executeOperation({
        query: 'mutation($agentRef: ID!, $appRef: ID) { startChat(agentRef: $agentRef, conversationName: "flow", appRef: $appRef) { chatId } }',
        variables,
      }, { contextValue: as(ann) });
      return r.body.kind === 'single' ? r.body.singleResult : null;
    };
    const refused = await exec({ agentRef: agentId });
    expect(refused?.errors?.[0]?.extensions?.code).toBe('CHAT_APP_NOT_IDENTIFIED');
    const ok = await exec({ agentRef: agentId, appRef: appA });
    expect(ok?.errors).toBeUndefined();
    expect((ok?.data as any)?.startChat?.chatId).toBeTruthy();
  });
});
