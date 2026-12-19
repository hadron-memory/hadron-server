/**
 * hadron-server#1418 — the server-owned chat turn and judge (`runChatTurn`, `judgeChatReply`).
 *
 * Holger's six rulings of 2026-11-11 (issue comment 6794472861) and the CHECKED body's A1-A10. Every model call here goes
 * to a fake provider (the `chatTurnDeps` seam): no real provider, no production data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { chatNodeByLocOrThrow, cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { memoryMutations } from '../../../../core/api/graphql/schema/resolvers.mutation.memory.js';
import { chatMutations } from './resolvers.mutation.chat.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey } from '../../../../core/lib/nodeCrypto.js';
import { encryptWithSecret } from '../../../test/encryptMemoryWithSecret.js';
import { withTestOperationKey } from '../../../../../shared/test/operationKey.js';

/** Set by a pin to make the Nth organization quota reservation of a request throw (0: never). */
const orgReserve = vi.hoisted(() => ({ throwOnCall: 0, calls: 0 }));
vi.mock('../../../jobs/appRuns.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../jobs/appRuns.js')>();
  return {
    ...real,
    reserveQuota: async (...args: Parameters<typeof real.reserveQuota>) => {
      if (args[1] === 'org' && ++orgReserve.calls === orgReserve.throwOnCall) throw new Error('synthetic counter fault');
      return real.reserveQuota(...args);
    },
  };
});
/**
 * Set by a pin: `lostAck` makes the Nth message append of a request commit and then lose its acknowledgement;
 * `rollBack` makes the Nth fail inside its transaction; `beforeRootUpdate` runs once before the next chat-root update.
 */
const chatRootFault = vi.hoisted(() => ({ lostAck: 0, rollBack: 0, appends: 0, beforeRootUpdate: null as null | (() => Promise<void>) }));
vi.mock('../../../lib/chatRoot.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/chatRoot.js')>();
  return {
    ...real,
    appendChatMessage: (async (db, chat, enc, insert, opts) => {
      const n = ++chatRootFault.appends;
      const out = await real.appendChatMessage(db, chat, enc, async (args) => {
        const inserted = await insert(args);
        if (n === chatRootFault.rollBack) throw new Error('synthetic fault inside the message transaction');
        return inserted;
      }, opts);
      if (n === chatRootFault.lostAck) throw new Error('synthetic lost acknowledgement');
      return out;
    }) as typeof real.appendChatMessage,
    updateChatRootData: (async (...args) => {
      const hook = chatRootFault.beforeRootUpdate;
      chatRootFault.beforeRootUpdate = null;
      if (hook) await hook();
      return real.updateChatRootData(...args);
    }) as typeof real.updateChatRootData,
  };
});
const KEY = 'sk-1418-SECRET-never-leaves';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const M = resolvers.Mutation as Any;

/** The seam module; absent on main, so every pin that needs it fails for that reason. */
async function seam(): Promise<Any> {
  try {
    const mod = await import('../../../controller/operations/chatTurn.js');
    return mod.chatTurnDeps;
  } catch {
    throw new Error('chatTurn seam missing: runChatTurn / judgeChatReply are not built');
  }
}

interface TurnCall { system: string; messages: Array<{ role: string; content: string }>; maxTokens: number; timeoutMs: number; tools: unknown; toolChoice: unknown }
let turnCalls: TurnCall[] = [];
let judgeCalls: Array<{ system?: string; prompt: string; maxTokens?: number; timeoutMs?: number }> = [];
let restore: Array<() => void> = [];

function respondCall(message: string, extra: Record<string, unknown> = {}) {
  return { text: '', calls: [{ name: 'respond', input: { message, onTrack: true, ...extra }, invalid: false }], tokensIn: 100, tokensOut: 20 };
}

async function fakeTurn(impl: (req: TurnCall) => Promise<unknown> | unknown = () => respondCall('hello from the fake')) {
  const deps = await seam();
  const prev = deps.generateTurn;
  deps.generateTurn = async (_resolved: unknown, req: TurnCall) => { turnCalls.push(req); return impl(req); };
  restore.push(() => { deps.generateTurn = prev; });
}

async function fakeJudge(impl: (req: Any) => Promise<unknown> | unknown = () => ({ text: '{"score": 0.8, "rationale": "fits"}', tokensIn: 50, tokensOut: 10, provider: 'openai', model: 'gpt-x' })) {
  const deps = await seam();
  const prev = deps.generateJudge;
  deps.generateJudge = async (_resolved: unknown, req: Any) => { judgeCalls.push(req); return impl(req); };
  restore.push(() => { deps.generateJudge = prev; });
}

let org: { id: string };
let admin: { id: string };
let alice: { id: string };
let carol: { id: string };
let outsider: { id: string };
let agent: { id: string; systemMemoryId: string };
let app: { id: string };
let config: { id: string };

const ctxFor = (userId: string, roles: string[] = ['READER']): Context => ({ db, roles: roles as never, userId });

async function seedScript(systemMemoryId: string) {
  const nodes: Array<{ loc: string; data?: unknown; content?: string }> = [
    { loc: 'conversations' },
    { loc: 'conversations:intake', data: { stageOrder: ['scope', 'wrap'], isSetup: false } },
    { loc: 'conversations:intake:scope', data: { promptRef: 'prompts:intake:scope' } },
    { loc: 'conversations:intake:wrap', data: { promptRef: 'prompts:intake:scope' } },
    { loc: 'prompts' },
    { loc: 'prompts:intake' },
    { loc: 'prompts:intake:scope', content: 'Ask about the scope.' },
  ];
  for (const n of nodes) {
    await db.node.upsert({
      where: { loc_memoryId: { loc: n.loc, memoryId: systemMemoryId } },
      update: { data: (n.data ?? undefined) as never, content: n.content ?? undefined },
      create: { id: generateId(), memoryId: systemMemoryId, loc: n.loc, name: n.loc.split(':').pop()!, nodeType: 'system', data: (n.data ?? null) as never, content: n.content ?? null },
    });
  }
}

beforeEach(async () => {
  turnCalls = [];
  judgeCalls = [];
  restore = [];
  orgReserve.throwOnCall = 0;
  orgReserve.calls = 0;
  Object.assign(chatRootFault, { lostAck: 0, rollBack: 0, appends: 0, beforeRootUpdate: null });
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-1418', urn: 'org-1418' } });
  admin = await db.user.create({ data: { githubId: 14180, githubUsername: 'admin-1418', roles: ['READER'] } });
  alice = await db.user.create({ data: { githubId: 14181, githubUsername: 'alice-1418', roles: ['READER'] } });
  carol = await db.user.create({ data: { githubId: 14182, githubUsername: 'carol-1418', roles: ['READER'] } });
  outsider = await db.user.create({ data: { githubId: 14183, githubUsername: 'out-1418', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  for (const u of [alice, carol]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'CONTRIBUTOR' } });
  agent = await resolvers.Mutation.createAgent({}, { orgRef: org.id, name: 'turn-agent', visibility: 'ORGANIZATION' }, ctxFor(admin.id, ['ADMIN'])) as Any;
  await seedScript(agent.systemMemoryId);
  app = await db.app.create({ data: { name: 'Turn App', urn: 'org-1418:turn-app', organizationId: org.id, appAgents: { create: { agentId: agent.id } } } });
  // A shared chat is started by an AppMember (#5394); the manager is one too, so it may read the App's shared chats.
  for (const u of [admin, alice, carol]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
  config = await db.aiServiceConfig.create({
    data: { name: 'default', appId: app.id, provider: 'openai', model: 'gpt-x', apiKeyEncrypted: encryptToken(KEY), apiKeyPreview: 'sk-…aves' },
  });
  await serveEveryAgent(db);
});

afterEach(() => {
  for (const r of restore.reverse()) r();
  vi.restoreAllMocks();
  delete process.env.BILLING_DEBIT_ENABLED;
});

const startChat = async (userId: string, scope: 'private' | 'shared' = 'shared') =>
  (await resolvers.Mutation.startChat({}, { agentRef: agent.id, scope, appRef: app.id }, ctxFor(userId)) as Any).chatId as string;
const turn = (ctx: Context, chatId: string, userMessage: string, clientKey: string) => M.runChatTurn({}, { chatId, userMessage, clientKey }, ctx);
const judge = (ctx: Context, chatId: string, messageId: string, criterion: string, clientKey: string) =>
  M.judgeChatReply({}, { chatId, messageId, criterion, clientKey }, ctx);
const refusal = (p: () => Promise<unknown>) => Promise.resolve().then(p).then(() => null, (e) => ({ message: (e as Error).message, extensions: (e as Any).extensions ?? null }));

describe('#6103 live Agent and App chat limits', () => {
  it('refuses above-maximum values on both settings writers', async () => {
    for (const update of [
      () => M.updateAgent({}, { ref: agent.id, chatTurnLimits: { inputChars: 8001 } }, ctxFor(admin.id, ['ADMIN'])),
      () => M.updateApp({}, { ref: app.id, chatTurnLimits: { inputChars: 8001 } }, ctxFor(admin.id, ['ADMIN'])),
    ]) expect(await refusal(update)).toMatchObject({ extensions: { code: 'BAD_USER_INPUT', field: 'inputChars' } });
  });
  it('reads live values and chooses the lower Agent or App input and output limits', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { inputChars: 4, outputTokens: 25 } }, ctxFor(admin.id, ['ADMIN']));
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { inputChars: 8, outputTokens: 10 } }, ctxFor(admin.id, ['ADMIN']));
    expect(await refusal(() => turn(ctxFor(alice.id), chatId, '12345', 'limit-input'))).toMatchObject({ extensions: { code: 'BAD_USER_INPUT', field: 'userMessage' } });
    await turn(ctxFor(alice.id), chatId, 'hey', 'limit-output');
    expect(turnCalls[0].maxTokens).toBe(10);
  });
});

describe('#6103 seven limits', () => {
  it('validates every value and refuses an unauthorized writer', async () => {
    const { CHAT_LIMIT_MAXIMUMS } = await import('../../../lib/chatTurnLimits.js');
    for (const [field, max] of Object.entries(CHAT_LIMIT_MAXIMUMS)) {
      for (const n of [0, -1, 1.5, max + 1]) {
        for (const method of [M.updateAgent, M.updateApp]) {
          const ref = method === M.updateAgent ? agent.id : app.id;
          expect(await refusal(() => method({}, { ref, chatTurnLimits: { [field]: n } }, ctxFor(admin.id, ['ADMIN'])))).toMatchObject({ extensions: { code: 'BAD_USER_INPUT', field } });
        }
      }
    }
    expect(await refusal(() => M.updateAgent({}, { ref: agent.id, chatTurnLimits: { inputChars: 2 } }, ctxFor(alice.id)))).not.toBeNull();
    expect(await refusal(() => M.updateApp({}, { ref: app.id, chatTurnLimits: { inputChars: 2 } }, ctxFor(alice.id)))).not.toBeNull();
  });
  it('rejects unknown keys and malformed input and applies replace, omit and clear on both writers', async () => {
    for (const [method, ref, read] of [
      [M.updateAgent, agent.id, () => db.agent.findUniqueOrThrow({ where: { id: agent.id } })],
      [M.updateApp, app.id, () => db.app.findUniqueOrThrow({ where: { id: app.id } })],
    ] as const) {
      for (const value of [{ extra: 1 }, { criterionChars: 1 }, { inputChars: '2' }, [], 'text']) {
        expect(await refusal(() => method({}, { ref, chatTurnLimits: value }, ctxFor(admin.id, ['ADMIN'])))).toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      }
      await method({}, { ref, chatTurnLimits: { inputChars: 4, outputTokens: 7 } }, ctxFor(admin.id, ['ADMIN']));
      await method({}, { ref }, ctxFor(admin.id, ['ADMIN']));
      expect((await read()).chatTurnLimits).toEqual({ inputChars: 4, outputTokens: 7 });
      await method({}, { ref, chatTurnLimits: { historyChars: 8 } }, ctxFor(admin.id, ['ADMIN']));
      expect((await read()).chatTurnLimits).toEqual({ historyChars: 8 });
      await method({}, { ref, chatTurnLimits: {} }, ctxFor(admin.id, ['ADMIN']));
      expect((await read()).chatTurnLimits).toEqual({});
      await method({}, { ref, chatTurnLimits: null }, ctxFor(admin.id, ['ADMIN']));
      expect((await read()).chatTurnLimits).toBeNull();
    }
  });
  it('keeps malformed stored values from raising or lowering effective limits', async () => {
    const { CHAT_LIMIT_MAXIMUMS, effectiveChatLimits } = await import('../../../lib/chatTurnLimits.js');
    for (const value of [null, [], 'invalid', { inputChars: '2' }, { inputChars: 0 }, { inputChars: -1 }, { inputChars: 1.5 }]) {
      expect(effectiveChatLimits(value)).toEqual(CHAT_LIMIT_MAXIMUMS);
    }
    expect(effectiveChatLimits({ inputChars: CHAT_LIMIT_MAXIMUMS.inputChars + 1 }).inputChars).toBe(CHAT_LIMIT_MAXIMUMS.inputChars);
  });
  it('caps both turn and judge output when config maxTokens exceeds their live limits', async () => {
    await db.aiServiceConfig.update({ where: { id: config.id }, data: { params: { maxTokens: 9999 } } });
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { outputTokens: 20, judgeOutputTokens: 10 } }, ctxFor(admin.id, ['ADMIN']));
    await fakeTurn(); await fakeJudge();
    const chatId = await startChat(admin.id);
    const result = await turn(ctxFor(admin.id), chatId, 'hi', 'large-config-turn');
    await judge(ctxFor(admin.id), chatId, result.assistantMessageId, 'ok', 'large-config-judge');
    expect(turnCalls[0].maxTokens).toBe(20);
    expect(judgeCalls[0].maxTokens).toBe(10);
  });
  it('caps config maxTokens at platform maximums when no live limits are set', async () => {
    await db.aiServiceConfig.update({ where: { id: config.id }, data: { params: { maxTokens: 9999 } } });
    await fakeTurn(); await fakeJudge();
    const chatId = await startChat(admin.id);
    const result = await turn(ctxFor(admin.id), chatId, 'hi', 'platform-ceiling-turn');
    await judge(ctxFor(admin.id), chatId, result.assistantMessageId, 'ok', 'platform-ceiling-judge');
    expect(turnCalls[0].maxTokens).toBe(2048);
    expect(judgeCalls[0].maxTokens).toBe(256);
  });
  it('caps judge output and quota reservation to a smaller config maximum', async () => {
    await fakeTurn();
    const chatId = await startChat(admin.id);
    const result = await turn(ctxFor(admin.id), chatId, 'hi', 'judge-ceiling-turn');
    await db.aiServiceConfig.update({ where: { id: config.id }, data: { params: { maxTokens: 7 } } });
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { judgeOutputTokens: 20 } }, ctxFor(admin.id, ['ADMIN']));
    await db.quotaCounter.deleteMany({ where: { action: 'llm.tokens' } });
    let used = -1;
    await fakeJudge(async req => {
      used = (await db.quotaCounter.findFirstOrThrow({ where: { scopeKind: 'app', scopeId: app.id, action: 'llm.tokens' } })).used;
      expect(used).toBe(7 + Math.ceil(((req.system?.length ?? 0) + req.prompt.length) / 4));
      return { text: '{"score": 0.8, "rationale": "fits"}', tokensIn: 50, tokensOut: 10, provider: 'openai', model: 'gpt-x' };
    });
    await judge(ctxFor(admin.id), chatId, result.assistantMessageId, 'ok', 'judge-config-ceiling');
    expect(judgeCalls[0].maxTokens).toBe(7);
    expect(used).toBeGreaterThan(7);
  });
  it('trims history and passes lower turn and judge budgets and deadlines', async () => {
    await fakeTurn(); await fakeJudge();
    const chatId = await startChat(admin.id);
    await turn(ctxFor(admin.id), chatId, 'older', 'old');
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { historyMessages: 1, historyChars: 3, outputTokens: 50, judgeOutputTokens: 20, modelCallMs: 2000, requestMs: 1000 } }, ctxFor(admin.id, ['ADMIN']));
    const t = await turn(ctxFor(admin.id), chatId, 'new', 'new');
    expect(turnCalls[1].messages).toHaveLength(1);
    expect(turnCalls[1].messages[0].content).toBe('new');
    expect(turnCalls[1].maxTokens).toBe(50);
    expect(turnCalls[1].timeoutMs).toBeGreaterThan(0);
    expect(turnCalls[1].timeoutMs).toBeLessThanOrEqual(1000);
    await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'judge-limits');
    expect(judgeCalls[0].maxTokens).toBe(20);
    expect(judgeCalls[0].timeoutMs).toBeGreaterThan(0);
    expect(judgeCalls[0].timeoutMs).toBeLessThanOrEqual(1000);
  });
  it('applies live limits and the chosen config ceiling to a welcome turn', async () => {
    const chosen = await db.aiServiceConfig.create({ data: { name: 'welcome-limits', appId: app.id, provider: 'openai', model: 'chosen-model', apiKeyEncrypted: encryptToken(KEY), params: { maxTokens: 7 } } });
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { inputChars: 4, outputTokens: 30 } }, ctxFor(admin.id, ['ADMIN']));
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { outputTokens: 20 } }, ctxFor(admin.id, ['ADMIN']));
    let used: string | undefined;
    const deps = await seam();
    const prev = deps.generateTurn;
    deps.generateTurn = async (resolved: Any, req: TurnCall) => { used = resolved.config.id; turnCalls.push(req); return respondCall('welcome'); };
    restore.push(() => { deps.generateTurn = prev; });
    const chatId = await startChat(alice.id);
    const result = await M.runChatTurn({}, { chatId, userMessage: null, clientKey: 'welcome-limits', aiConfigChoice: chosen.id }, ctxFor(alice.id));
    expect(result.state).toBe('APPLIED');
    expect(used).toBe(chosen.id);
    expect(turnCalls[0].maxTokens).toBe(7);
    expect(turnCalls[0].messages).toEqual([{ role: 'user', content: 'Please begin the conversation.' }]);
  });
  it('stops without a model call when the lowered request deadline has elapsed', async () => {
    await fakeTurn();
    const chatId = await startChat(admin.id);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { requestMs: 1 } }, ctxFor(admin.id, ['ADMIN']));
    const deps = await seam();
    const now = deps.now;
    let calls = 0;
    deps.now = () => calls++ === 0 ? 1000 : 1002;
    restore.push(() => { deps.now = now; });
    const result = await turn(ctxFor(admin.id), chatId, 'hi', 'expired-lowered-deadline');
    expect(result).toMatchObject({ state: 'FAILED', errorCode: 'DEADLINE_EXCEEDED' });
    expect(turnCalls).toHaveLength(0);
  });
  it('uses the config output ceiling and reserves the effective limit', async () => {
    await db.aiServiceConfig.update({ where: { id: config.id }, data: { params: { maxTokens: 7 } } });
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { outputTokens: 20, historyChars: 8 } }, ctxFor(admin.id, ['ADMIN']));
    let reserved = 0;
    await fakeTurn(async () => {
      const row = await db.quotaCounter.findFirstOrThrow({ where: { scopeKind: 'app', scopeId: app.id, action: 'llm.tokens' } });
      reserved = row.used;
      return respondCall('ok');
    });
    const chatId = await startChat(admin.id);
    await turn(ctxFor(admin.id), chatId, 'hi', 'quota-limits');
    expect(turnCalls[0].maxTokens).toBe(7);
    expect(reserved).toBeLessThan(2048);
  });
  it('reserves on the lowered output and history limits rather than the platform maximum', async () => {
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { outputTokens: 20, historyChars: 8 } }, ctxFor(admin.id, ['ADMIN']));
    let reserved = 0;
    await fakeTurn(async () => {
      const row = await db.quotaCounter.findFirstOrThrow({ where: { scopeKind: 'app', scopeId: app.id, action: 'llm.tokens' } });
      reserved = row.used;
      return respondCall('ok');
    });
    const chatId = await startChat(admin.id);
    await turn(ctxFor(admin.id), chatId, 'hi', 'quota-lowered');
    expect(reserved).toBeLessThan(2048);
  });
});

describe('#6103 isolated limit controls', () => {
  it('combines each independently: unset, Agent lower, and App lower', async () => {
    const { CHAT_LIMIT_MAXIMUMS, effectiveChatLimits } = await import('../../../lib/chatTurnLimits.js');
    for (const [key, max] of Object.entries(CHAT_LIMIT_MAXIMUMS)) {
      expect(effectiveChatLimits()[key as keyof typeof CHAT_LIMIT_MAXIMUMS]).toBe(max);
      expect(effectiveChatLimits({ [key]: 1 }, { [key]: 2 })[key as keyof typeof CHAT_LIMIT_MAXIMUMS]).toBe(1);
      expect(effectiveChatLimits({ [key]: 2 }, { [key]: 1 })[key as keyof typeof CHAT_LIMIT_MAXIMUMS]).toBe(1);
    }
  });
  it('history message count and character limits independently drop oldest messages', async () => {
    const { trimHistory } = await import('../../../controller/operations/chatTurn.js');
    const { CHAT_LIMIT_MAXIMUMS } = await import('../../../lib/chatTurnLimits.js');
    const history = [{ role: 'user' as const, content: 'aaa' }, { role: 'assistant' as const, content: 'bbb' }, { role: 'user' as const, content: 'ccc' }];
    expect(trimHistory(history, { ...CHAT_LIMIT_MAXIMUMS, historyMessages: 2 }).map(x => x.content)).toEqual(['bbb', 'ccc']);
    expect(trimHistory(history, { ...CHAT_LIMIT_MAXIMUMS, historyChars: 4 }).map(x => x.content)).toEqual(['ccc']);
  });
  it('model and request deadlines independently bound both calls', async () => {
    await fakeTurn(); await fakeJudge();
    const deps = await seam();
    const now = deps.now; deps.now = () => 1000; restore.push(() => { deps.now = now; });
    const chatId = await startChat(admin.id);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { modelCallMs: 200, requestMs: 1000 } }, ctxFor(admin.id, ['ADMIN']));
    let t = await turn(ctxFor(admin.id), chatId, 'a', 'deadline-model');
    await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'judge-model');
    expect(turnCalls[0].timeoutMs).toBe(200); expect(judgeCalls[0].timeoutMs).toBe(200);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { modelCallMs: 2000, requestMs: 100 } }, ctxFor(admin.id, ['ADMIN']));
    t = await turn(ctxFor(admin.id), chatId, 'b', 'deadline-request');
    await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'judge-request');
    expect(turnCalls[1].timeoutMs).toBe(100); expect(judgeCalls[1].timeoutMs).toBe(100);
  });
});

describe('#6103 GraphQL surface', () => {
  it('exposes maxima and round-trips both settings through the real schema', async () => {
    const { ApolloServer } = await import('@apollo/server');
    const api = new ApolloServer<Context>({ typeDefs, resolvers });
    try {
      const r = await api.executeOperation({
        query: 'mutation($agent: ID!, $app: ID!, $limits: JSON) { a: updateAgent(ref: $agent, chatTurnLimits: $limits) { chatTurnLimits } b: updateApp(ref: $app, chatTurnLimits: $limits) { chatTurnLimits } }',
        variables: { agent: agent.id, app: app.id, limits: { inputChars: 23 } },
      }, { contextValue: ctxFor(admin.id, ['ADMIN']) });
      expect(r.body.kind).toBe('single');
      if (r.body.kind !== 'single') throw new Error('unexpected response');
      expect(r.body.singleResult.errors).toBeUndefined();
      expect(r.body.singleResult.data).toMatchObject({ a: { chatTurnLimits: { inputChars: 23 } }, b: { chatTurnLimits: { inputChars: 23 } } });
      const q = await api.executeOperation({ query: 'query { chatTurnLimitMaximums }' }, { contextValue: ctxFor(admin.id) });
      if (q.body.kind !== 'single') throw new Error('unexpected response');
      expect(q.body.singleResult.errors).toBeUndefined();
      expect(q.body.singleResult.data?.chatTurnLimitMaximums).toMatchObject({ inputChars: 8000, outputTokens: 2048 });
    } finally { await api.stop(); }
  });
});

describe('#6103 individual limit red pins', () => {
  it.each(['historyMessages', 'historyChars'] as const)('honors lower %s', async field => {
    await fakeTurn();
    const chatId = await startChat(admin.id);
    await turn(ctxFor(admin.id), chatId, 'older', `before-${field}`);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { [field]: field === 'historyMessages' ? 1 : 3 } }, ctxFor(admin.id, ['ADMIN']));
    await turn(ctxFor(admin.id), chatId, 'new', `after-${field}`);
    expect(turnCalls[1].messages.map(m => m.content)).toEqual(['new']);
  });
  it('honors lower outputTokens', async () => {
    await fakeTurn();
    const chatId = await startChat(admin.id);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { outputTokens: 17 } }, ctxFor(admin.id, ['ADMIN']));
    await turn(ctxFor(admin.id), chatId, 'hi', 'out-limit');
    expect(turnCalls[0].maxTokens).toBe(17);
  });
  it('honors lower judgeOutputTokens', async () => {
    await fakeTurn(); await fakeJudge();
    const chatId = await startChat(admin.id);
    const t = await turn(ctxFor(admin.id), chatId, 'hi', 'judge-prereq');
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { judgeOutputTokens: 19 } }, ctxFor(admin.id, ['ADMIN']));
    await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'judge-budget');
    expect(judgeCalls[0].maxTokens).toBe(19);
  });
  it.each(['modelCallMs', 'requestMs'] as const)('honors lower %s', async field => {
    await fakeTurn();
    const deps = await seam();
    const before = deps.now; deps.now = () => 1000; restore.push(() => { deps.now = before; });
    const chatId = await startChat(admin.id);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { [field]: 1000 } }, ctxFor(admin.id, ['ADMIN']));
    await turn(ctxFor(admin.id), chatId, 'hi', `deadline-${field}`);
    expect(turnCalls[0].timeoutMs).toBe(1000);
  });
});

describe('#6103 writer and combination red pins', () => {
  it.each(['agent', 'app'] as const)('refuses an above-platform input limit on the %s writer', async kind => {
    const action = kind === 'agent' ? M.updateAgent : M.updateApp;
    const ref = kind === 'agent' ? agent.id : app.id;
    const out = await refusal(() => action({}, { ref, chatTurnLimits: { inputChars: 8001 } }, ctxFor(admin.id, ['ADMIN'])));
    expect(out).toMatchObject({ extensions: { code: 'BAD_USER_INPUT', field: 'inputChars' } });
  });
  it.each(['agent', 'app'] as const)('uses the %s limit when it is the lower of both', async lower => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    await M.updateAgent({}, { ref: agent.id, chatTurnLimits: { inputChars: lower === 'agent' ? 3 : 7 } }, ctxFor(admin.id, ['ADMIN']));
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { inputChars: lower === 'app' ? 3 : 7 } }, ctxFor(admin.id, ['ADMIN']));
    const out = await refusal(() => turn(ctxFor(alice.id), chatId, 'four', `both-${lower}`));
    expect(out).toMatchObject({ extensions: { code: 'BAD_USER_INPUT', field: 'userMessage' } });
  });
});

describe('#6103 near-allowance quota', () => {
  it('reports a refused top-up before the user message is written (#6531) and refunds the initial reservation', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { outputTokens: 20, historyChars: 8 } }, ctxFor(admin.id, ['ADMIN']));
    await db.node.update({ where: { loc_memoryId: { loc: 'prompts:intake:scope', memoryId: agent.systemMemoryId } }, data: { content: 'p'.repeat(200_000) } });
    await db.quotaCounter.create({ data: { id: generateId(), scopeKind: 'app', scopeId: app.id, action: 'llm.tokens', window: 'day', used: 0, limit: 50, resetAt: new Date(Date.now() + 3_600_000) } });
    const result = await turn(ctxFor(alice.id), chatId, 'Hi', 'quota-top-up-refused');
    expect(result).toMatchObject({ state: 'FAILED', errorCode: 'QUOTA_EXCEEDED' });
    expect(turnCalls).toHaveLength(0);
    const messages = await db.node.findMany({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` } } });
    expect(messages).toHaveLength(0);
    expect((await db.quotaCounter.findFirstOrThrow({ where: { scopeKind: 'app', scopeId: app.id, action: 'llm.tokens' } })).used).toBe(0);
  });
  it('admits a turn when its lowered budgets fit the remaining App allowance', async () => {
    await fakeTurn();
    const chatId = await startChat(admin.id);
    await M.updateApp({}, { ref: app.id, chatTurnLimits: { outputTokens: 20, historyChars: 8 } }, ctxFor(admin.id, ['ADMIN']));
    await db.quotaCounter.create({ data: { id: generateId(), scopeKind: 'app', scopeId: app.id, action: 'llm.tokens', window: 'day', used: 5000, limit: 7048, resetAt: new Date(Date.now() + 3_600_000) } });
    const result = await turn(ctxFor(admin.id), chatId, 'hi', 'quota-near-allowance');
    expect(result.state).toBe('APPLIED');
    expect(turnCalls).toHaveLength(1);
  });
});
