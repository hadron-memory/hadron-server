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
/** Set by a pin to make the chat's write gate refuse. */
const writeGate = vi.hoisted(() => ({ deny: false }));
vi.mock('../../../../core/api/graphql/schema/resolvers.helpers.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../core/api/graphql/schema/resolvers.helpers.js')>();
  const { GraphQLError } = await import('graphql');
  return {
    ...real,
    requireMemoryWriteAccess: async (...args: Parameters<typeof real.requireMemoryWriteAccess>) => {
      if (writeGate.deny) throw new GraphQLError('read only', { extensions: { code: 'FORBIDDEN' } });
      return real.requireMemoryWriteAccess(...args);
    },
  };
});
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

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
  writeGate.deny = false;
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

describe('#1418 A1/A2 — idempotency: a replay returns the stored result and never calls the model again', () => {
  it('A1: the same client key returns the stored turn and makes no second model call', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const first = await turn(ctxFor(alice.id), chatId, 'Hi there', 'key-a1');
    expect(first.state).toBe('APPLIED');
    expect(first.replayed).toBe(false);
    expect(first.response.displayMessage).toBe('hello from the fake');
    const again = await turn(ctxFor(alice.id), chatId, 'Hi there', 'key-a1');
    expect(turnCalls).toHaveLength(1);
    expect(again.replayed).toBe(true);
    expect(again.turnId).toBe(first.turnId);
    expect(again.state).toBe('APPLIED');
    expect(again.response.displayMessage).toBe('hello from the fake');
    expect(again.assistantMessageId).toBe(first.assistantMessageId);
    // One user turn and one assistant turn, not two of each.
    const chat = await chatNodeByLocOrThrow(db, chatId);
    expect(await db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` } } })).toBe(2);
  });

  it('A1: a replay is answered even when a new turn would now be refused (the config is gone)', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const first = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-gone');
    await db.aiServiceConfig.delete({ where: { id: config.id } });
    const again = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-gone');
    expect(again).toMatchObject({ turnId: first.turnId, state: 'APPLIED', replayed: true });
    expect(turnCalls).toHaveLength(1);
  });

  it('A1: a second send that missed the first lookup (a same-key race) is caught under the claim lock', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const first = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-race');
    // The lookup before the claim sees nothing, as it would if the other send had not committed yet.
    const lookup = vi.spyOn(db.chatTurn, 'findUnique').mockResolvedValueOnce(null as never);
    const again = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-race');
    expect(lookup).toHaveBeenCalled();
    expect(again).toMatchObject({ turnId: first.turnId, state: 'APPLIED', replayed: true });
    expect(turnCalls).toHaveLength(1);
  });

  it('A1: the key is per caller — another participant with the same key gets their own turn', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const a = await turn(ctxFor(alice.id), chatId, 'Hi', 'same-key');
    const c = await turn(ctxFor(carol.id), chatId, 'Hi', 'same-key');
    expect(c.turnId).not.toBe(a.turnId);
    expect(c.replayed).toBe(false);
    expect(turnCalls).toHaveLength(2);
  });

  it('A2: an outcome that is UNKNOWN (the call timed out) is stored and never re-sent on replay', async () => {
    const { LlmOutcomeUnknownError } = await import('../../../lib/llm/index.js') as Any;
    await fakeTurn(() => { throw new LlmOutcomeUnknownError('openai'); });
    const chatId = await startChat(alice.id);
    const first = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-a2');
    expect(first.state).toBe('UNKNOWN');
    const again = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-a2');
    expect(again.state).toBe('UNKNOWN');
    expect(again.replayed).toBe(true);
    expect(turnCalls).toHaveLength(1);
  });

  it('A2 control: a provider refusal with a status is FAILED, and a new key is a new attempt', async () => {
    const { LlmInvocationError } = await import('../../../lib/llm/index.js');
    let n = 0;
    await fakeTurn(() => { n += 1; if (n === 1) throw new LlmInvocationError('400 bad request', 'openai', false); return respondCall('ok'); });
    const chatId = await startChat(alice.id);
    const first = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-f1');
    expect(first.state).toBe('FAILED');
    expect(first.errorCode).toBe('LLM_CALL_FAILED');
    const retry = await turn(ctxFor(alice.id), chatId, 'Hi', 'key-f2');
    expect(retry.state).toBe('APPLIED');
    expect(turnCalls).toHaveLength(2);
  });
});

describe('#1418 A3/A10 — one in-flight turn per chat, held by persisted state', () => {
  it('a second turn while one is RUNNING is refused CHAT_TURN_BUSY (retryable); the RUNNING row is committed, no transaction spans the call', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let seenFromOutside: string | null = null;
    let second: Any = null;
    const chatId = await startChat(alice.id);
    await fakeTurn(async () => {
      // Read from the pooled client, outside any transaction the turn might hold: the state must be committed.
      const row = await (db as Any).chatTurn.findFirst({ where: { clientKey: 'key-held' } });
      seenFromOutside = row?.state ?? null;
      second = await refusal(() => turn(ctxFor(carol.id), chatId, 'Me too', 'key-other'));
      await held;
      return respondCall('done');
    });
    const firstP = turn(ctxFor(alice.id), chatId, 'First', 'key-held');
    await vi.waitFor(() => expect(second).not.toBeNull(), { timeout: 10_000 });
    release();
    const first = await firstP;
    expect(seenFromOutside).toBe('RUNNING');
    expect(second.extensions.code).toBe('CHAT_TURN_BUSY');
    expect(second.extensions.retryable).toBe(true);
    expect(first.state).toBe('APPLIED');
    expect(turnCalls).toHaveLength(1);
    // Once the first is applied, the chat takes the next turn.
    const next = await turn(ctxFor(carol.id), chatId, 'Me too', 'key-other');
    expect(next.state).toBe('APPLIED');
  });

  it('a busy refusal writes nothing for the refused caller (no row, no user message)', async () => {
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    await (db as Any).chatTurn.create({ data: { id: generateId(), chatRootNodeId: chat.id, userId: alice.id, kind: 'TURN', clientKey: 'live', state: 'RUNNING' } });
    await fakeTurn();
    const before = await db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` } } });
    const e = await refusal(() => turn(ctxFor(carol.id), chatId, 'Hi', 'key-busy'));
    expect(e?.extensions?.code).toBe('CHAT_TURN_BUSY');
    expect(await (db as Any).chatTurn.count({ where: { clientKey: 'key-busy' } })).toBe(0);
    expect(await db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` } } })).toBe(before);
    expect(turnCalls).toHaveLength(0);
  });

  it('a turn left RUNNING past the request deadline no longer holds the chat; it reads as UNKNOWN', async () => {
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    const stale = await (db as Any).chatTurn.create({ data: { id: generateId(), chatRootNodeId: chat.id, userId: alice.id, kind: 'TURN', clientKey: 'crashed', state: 'RUNNING' } });
    await db.$executeRaw`UPDATE chat_turns SET updated_at = (now() AT TIME ZONE 'UTC') - interval '10 minutes' WHERE id = ${stale.id}`;
    await fakeTurn();
    const next = await turn(ctxFor(carol.id), chatId, 'Hi', 'key-after-crash');
    expect(next.state).toBe('APPLIED');
    const replay = await turn(ctxFor(alice.id), chatId, 'whatever', 'crashed');
    expect(replay.state).toBe('UNKNOWN');
    expect(turnCalls).toHaveLength(1);
  });

  it('A10: the SDL names CHAT_TURN_BUSY with the retryable marker, RATE_LIMITED and QUOTA_EXCEEDED on both mutations', () => {
    const sdl = String(typeDefs);
    const turnLine = sdl.split('\n').find((l) => /^\s*runChatTurn\(/.test(l)) ?? '';
    const judgeLine = sdl.split('\n').find((l) => /^\s*judgeChatReply\(/.test(l)) ?? '';
    const turnDoc = sdl.slice(Math.max(0, sdl.indexOf(turnLine) - 3000), sdl.indexOf(turnLine) + turnLine.length);
    const judgeDoc = sdl.slice(Math.max(0, sdl.indexOf(judgeLine) - 3000), sdl.indexOf(judgeLine) + judgeLine.length);
    expect(turnLine).not.toBe('');
    expect(judgeLine).not.toBe('');
    for (const code of ['CHAT_TURN_BUSY', 'retryable', 'RATE_LIMITED', 'retryAfterSeconds', 'QUOTA_EXCEEDED']) expect(turnDoc).toContain(code);
    for (const code of ['RATE_LIMITED', 'retryAfterSeconds', 'QUOTA_EXCEEDED']) expect(judgeDoc).toContain(code);
  });
});

describe('#1418 A4 — who may spend: one refusal, byte-identical to a missing chat', () => {
  async function missingChatRefusal(ctx: Context) {
    return refusal(() => turn(ctx, 'chats:does-not-exist-1418', 'Hi', 'k-missing'));
  }

  it('a non-participant, an App key, an impersonated caller and an anonymous caller each get the missing-chat answer, and nothing is spent', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const missing = await missingChatRefusal(ctxFor(alice.id));
    expect(missing?.extensions?.code).toBe('CHAT_NOT_FOUND');
    const callers: Array<[string, Context]> = [
      ['outsider', ctxFor(outsider.id)],
      ['app key', { db, roles: ['READER'] as never, appId: app.id, appKeyId: 'appkey-1418' }],
      ['impersonated', { db, roles: [] as never, userId: alice.id, impersonation: { actorUserId: admin.id, orgId: org.id } as never }],
      ['anonymous', { db, roles: [] as never }],
    ];
    for (const [label, ctx] of callers) {
      const e = await refusal(() => turn(ctx, chatId, 'Hi', `k-${label}`));
      expect({ label, e }).toEqual({ label, e: missing });
    }
    expect(turnCalls).toHaveLength(0);
    expect(await (db as Any).chatTurn.count()).toBe(0);
  });

  it('a participant who does not manage the Agent is refused the judge with the same answer; the Agent manager is served', async () => {
    await fakeTurn();
    await fakeJudge();
    const chatId = await startChat(alice.id);
    const t = await turn(ctxFor(alice.id), chatId, 'Hi', 'k-judge-setup');
    const missing = await refusal(() => judge(ctxFor(alice.id), 'chats:does-not-exist-1418', t.assistantMessageId, 'is polite', 'j0'));
    const e = await refusal(() => judge(ctxFor(alice.id), chatId, t.assistantMessageId, 'is polite', 'j1'));
    expect(e).toEqual(missing);
    expect(judgeCalls).toHaveLength(0);
    // The Agent's manager who also has access to the chat (shared chat in the App's memory) is served.
    const ok = await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'is polite', 'j2');
    expect(ok.evaluated).toBe(true);
    expect(ok.score).toBeCloseTo(0.8);
    expect(judgeCalls).toHaveLength(1);
  });

  it('the Agent manager without access to the chat (another user\'s private chat) is refused the judge', async () => {
    await fakeTurn();
    await fakeJudge();
    const chatId = await startChat(alice.id, 'private');
    const t = await turn(ctxFor(alice.id), chatId, 'Hi', 'k-priv');
    const missing = await refusal(() => judge(ctxFor(admin.id), 'chats:does-not-exist-1418', t.assistantMessageId, 'x', 'j0'));
    const e = await refusal(() => judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'x', 'j3'));
    expect(e).toEqual(missing);
    expect(judgeCalls).toHaveLength(0);
  });
});

describe('#1418 A5 — the config\'s key never leaves the server', () => {
  it('a provider error that echoes the key: the result, the stored row, the logs and the usage event carry none of it', async () => {
    const { LlmInvocationError } = await import('../../../lib/llm/index.js');
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
    await fakeTurn(() => { throw new LlmInvocationError(`401 invalid key ${KEY}`, 'openai', false); });
    const chatId = await startChat(alice.id);
    const out = await turn(ctxFor(alice.id), chatId, 'Hi', 'k-a5');
    expect(out.state).toBe('FAILED');
    expect(JSON.stringify(out)).not.toContain(KEY);
    const rows = await (db as Any).chatTurn.findMany();
    expect(JSON.stringify(rows)).not.toContain(KEY);
    const usage = await db.usageEvent.findMany({ where: { type: 'chat-turn' } });
    expect(usage).toHaveLength(1);
    expect(JSON.stringify(usage, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
  });

  it('a reply that echoes the key is redacted before it is stored or returned', async () => {
    await fakeTurn(() => respondCall(`your key is ${KEY}`));
    const chatId = await startChat(alice.id);
    const out = await turn(ctxFor(alice.id), chatId, 'Hi', 'k-a5b');
    expect(JSON.stringify(out)).not.toContain(KEY);
    const msg = await db.node.findUniqueOrThrow({ where: { id: out.assistantMessageId } });
    expect(msg.content ?? '').not.toContain(KEY);
  });
});

describe('#1418 A6 — limits', () => {
  it('input over 8,000 characters is refused before anything is written or called', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const e = await refusal(() => turn(ctxFor(alice.id), chatId, 'x'.repeat(8001), 'k-long'));
    expect(e?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(turnCalls).toHaveLength(0);
    expect(await (db as Any).chatTurn.count()).toBe(0);
    const ok = await turn(ctxFor(alice.id), chatId, 'x'.repeat(8000), 'k-long-ok');
    expect(ok.state).toBe('APPLIED');
  });

  it('history is the newest 50 messages and at most 32,000 characters, and always ends with this turn\'s message', async () => {
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    // 60 earlier messages of 1,000 characters each, written directly with their seq.
    for (let i = 1; i <= 60; i++) {
      await db.node.create({ data: {
        id: generateId(), memoryId: chat.memoryId, loc: `${chatId}:messages:${i}-${i % 2 ? 'user' : 'assistant'}`, name: `${i}`,
        nodeType: 'record', content: `m${i}:` + 'h'.repeat(996), data: { role: i % 2 ? 'user' : 'assistant' } as never, seq: i,
      } });
    }
    await fakeTurn();
    await turn(ctxFor(alice.id), chatId, 'the newest question', 'k-hist');
    const sent = turnCalls[0].messages;
    expect(sent.length).toBeLessThanOrEqual(50);
    expect(sent.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(32_000);
    expect(sent[sent.length - 1]).toEqual({ role: 'user', content: 'the newest question' });
    // Trimmed from the old end: the message just before this turn is kept.
    expect(sent[sent.length - 2].content.startsWith('m60:')).toBe(true);
    expect(sent.some((m) => m.content.startsWith('m1:'))).toBe(false);
  });

  it('short messages are cut at 50, not only by the character limit', async () => {
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    for (let i = 1; i <= 60; i++) {
      await db.node.create({ data: {
        id: generateId(), memoryId: chat.memoryId, loc: `${chatId}:messages:${i}-${i % 2 ? 'user' : 'assistant'}`, name: `${i}`,
        nodeType: 'record', content: `s${i}`, data: { role: i % 2 ? 'user' : 'assistant' } as never, seq: i,
      } });
    }
    await fakeTurn();
    await turn(ctxFor(alice.id), chatId, 'newest', 'k-count');
    expect(turnCalls[0].messages).toHaveLength(50);
    expect(turnCalls[0].messages[49].content).toBe('newest');
  });

  it('the trim itself keeps the newest 50, whatever the compile handed it', async () => {
    const { trimHistory } = await import('../../../controller/operations/chatTurn.js');
    const out = trimHistory(Array.from({ length: 60 }, (_, i) => ({ role: 'user' as const, content: `t${i}` })));
    expect(out).toHaveLength(50);
    expect([out[0].content, out[49].content]).toEqual(['t10', 't59']);
  });

  it('the model call is capped at 2,048 output tokens and 45 s', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    await turn(ctxFor(alice.id), chatId, 'Hi', 'k-cap');
    expect(turnCalls[0].maxTokens).toBe(2048);
    expect(turnCalls[0].timeoutMs).toBeLessThanOrEqual(45_000);
    expect(turnCalls[0].timeoutMs).toBeGreaterThan(0);
  });

  it('judge: criterion over 2,000 or a loaded reply over 8,000 characters is refused; only an assistant message of the same chat is judged', async () => {
    await fakeJudge();
    const chatId = await startChat(admin.id);
    const otherChatId = await startChat(admin.id);
    let n = 0;
    await fakeTurn(() => { n += 1; return respondCall(n === 2 ? 'y'.repeat(8001) : 'short'); });
    const t1 = await turn(ctxFor(admin.id), chatId, 'Hi', 'k-j1');
    const t2 = await turn(ctxFor(admin.id), chatId, 'Again', 'k-j2');
    const tOther = await turn(ctxFor(admin.id), otherChatId, 'Hi', 'k-j3');
    const tooLongCriterion = await refusal(() => judge(ctxFor(admin.id), chatId, t1.assistantMessageId, 'c'.repeat(2001), 'jl1'));
    expect(tooLongCriterion?.extensions?.code).toBe('BAD_USER_INPUT');
    const tooLongReply = await refusal(() => judge(ctxFor(admin.id), chatId, t2.assistantMessageId, 'ok', 'jl2'));
    expect(tooLongReply?.extensions?.code).toBe('BAD_USER_INPUT');
    const missing = await refusal(() => judge(ctxFor(admin.id), 'chats:does-not-exist-1418', t1.assistantMessageId, 'ok', 'jl0'));
    const otherChat = await refusal(() => judge(ctxFor(admin.id), chatId, tOther.assistantMessageId, 'ok', 'jl3'));
    expect(otherChat).toEqual(missing);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    const userMsg = await db.node.findFirstOrThrow({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` }, name: { endsWith: '-user' } } });
    const notAssistant = await refusal(() => judge(ctxFor(admin.id), chatId, userMsg.id, 'ok', 'jl4'));
    expect(notAssistant).toEqual(missing);
    expect(judgeCalls).toHaveLength(0);
    const ok = await judge(ctxFor(admin.id), chatId, t1.assistantMessageId, 'c'.repeat(2000), 'jl5');
    expect(ok.evaluated).toBe(true);
  });
});

/** The rate window is a fixed clock minute: start the ten-plus-one with enough of it left that they share one window. */
async function freshRateWindow(needMs = 30_000) {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < needMs) await new Promise((r) => setTimeout(r, left + 250));
}

describe('#1418 A7 — rate, quota and usage', () => {
  it('the eleventh turn in a minute is refused RATE_LIMITED with retryAfterSeconds, before the model call', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    await freshRateWindow();
    for (let i = 0; i < 10; i++) expect((await turn(ctxFor(alice.id), chatId, `m${i}`, `rk${i}`)).state).toBe('APPLIED');
    const e = await refusal(() => turn(ctxFor(alice.id), chatId, 'one more', 'rk10'));
    expect(e?.extensions?.code).toBe('RATE_LIMITED');
    expect(e?.extensions?.retryAfterSeconds).toBeGreaterThan(0);
    expect(turnCalls).toHaveLength(10);
    // The refused attempt left no claim: the same key may be sent again once the window allows.
    expect(await (db as Any).chatTurn.count({ where: { clientKey: 'rk10' } })).toBe(0);
  }, 120_000);

  it('the App and organization llm.tokens counters are reserved before the call and settled to actual use', async () => {
    let seen: Array<{ scopeKind: string; used: number }> = [];
    await fakeTurn(async () => {
      seen = (await db.quotaCounter.findMany({ where: { action: 'llm.tokens' } })).map((r) => ({ scopeKind: r.scopeKind, used: r.used }));
      return respondCall('ok');
    });
    const chatId = await startChat(alice.id);
    await turn(ctxFor(alice.id), chatId, 'Hi', 'qk1');
    // During the call both counters held a reservation of at least the output cap.
    expect(seen.find((r) => r.scopeKind === 'app')!.used).toBeGreaterThanOrEqual(2048);
    expect(seen.find((r) => r.scopeKind === 'org')!.used).toBeGreaterThanOrEqual(2048);
    const after = await db.quotaCounter.findMany({ where: { action: 'llm.tokens' } });
    expect(after.find((r) => r.scopeKind === 'app' && r.scopeId === app.id)!.used).toBe(120);
    expect(after.find((r) => r.scopeKind === 'org' && r.scopeId === org.id)!.used).toBe(120);
    expect(after.some((r) => r.scopeKind === 'user')).toBe(false);
  });

  it('a spent App counter is refused QUOTA_EXCEEDED before the call and before any write', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    await db.quotaCounter.create({ data: { id: generateId(), scopeKind: 'app', scopeId: app.id, action: 'llm.tokens', window: 'day', used: 0, limit: 10, resetAt: new Date(Date.now() + 3_600_000) } });
    const before = await db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` } } });
    const e = await refusal(() => turn(ctxFor(alice.id), chatId, 'Hi', 'qk2'));
    expect(e?.extensions?.code).toBe('QUOTA_EXCEEDED');
    expect(turnCalls).toHaveLength(0);
    expect(await db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` } } })).toBe(before);
    const org0 = await db.quotaCounter.findFirst({ where: { scopeKind: 'org', scopeId: org.id, action: 'llm.tokens' } });
    expect(org0?.used ?? 0).toBe(0);
  });

  it('one chat-turn UsageEvent per attempt, failed attempts included, naming the billable account and the user; BYOK writes no debit', async () => {
    process.env.BILLING_DEBIT_ENABLED = 'true';
    const { LlmInvocationError } = await import('../../../lib/llm/index.js');
    let n = 0;
    await fakeTurn(() => { n += 1; if (n === 1) throw new LlmInvocationError('500', 'openai', true); return respondCall('ok'); });
    const chatId = await startChat(alice.id);
    await turn(ctxFor(alice.id), chatId, 'Hi', 'uk1');
    await turn(ctxFor(alice.id), chatId, 'Hi', 'uk2');
    const usage = await db.usageEvent.findMany({ where: { type: 'chat-turn' }, orderBy: { createdAt: 'asc' } });
    expect(usage).toHaveLength(2);
    for (const u of usage) {
      expect(u.userId).toBe(alice.id);
      expect(u.organizationId).toBe(org.id);
      expect(u.keyOwnerType).toBe('APP');
    }
    expect(usage[0].tokensIn ?? 0).toBe(0);
    expect(usage[1].tokensIn).toBe(100);
    expect(await db.creditLedgerEntry.count()).toBe(0);
  });

  it('the judge writes one chat-judge UsageEvent and has its own rate window', async () => {
    await fakeTurn();
    await fakeJudge();
    const chatId = await startChat(admin.id);
    const t = await turn(ctxFor(admin.id), chatId, 'Hi', 'jt');
    // All eleven judges, the first included, must share one window.
    await freshRateWindow();
    await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'ju1');
    const usage = await db.usageEvent.findMany({ where: { type: 'chat-judge' } });
    expect(usage).toHaveLength(1);
    expect(usage[0].userId).toBe(admin.id);
    expect(usage[0].organizationId).toBe(org.id);
    for (let i = 2; i <= 10; i++) await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', `ju${i}`);
    const e = await refusal(() => judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'ju11'));
    expect(e?.extensions?.code).toBe('RATE_LIMITED');
    expect(e?.extensions?.retryAfterSeconds).toBeGreaterThan(0);
    expect(judgeCalls).toHaveLength(10);
  }, 120_000);
});

describe('#1418 A8 — judge parity with the portal judge', () => {
  it('sends the portal\'s system text and reply/criterion framing with a 256-token cap, and parses a fenced answer', async () => {
    await fakeTurn(() => respondCall('The weather is fine.'));
    await fakeJudge(() => ({ text: 'Sure:\n```json\n{"score": 1.4, "rationale": " clear "}\n```', tokensIn: 5, tokensOut: 5, provider: 'openai', model: 'gpt-x' }));
    const chatId = await startChat(admin.id);
    const t = await turn(ctxFor(admin.id), chatId, 'Weather?', 'pk');
    const out = await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'mentions the weather', 'pj');
    expect(judgeCalls[0].system).toBe(`You are a strict evaluator. Given a chatbot reply and a criterion, respond with ONLY a JSON object of the form:
{"score": <number 0..1>, "rationale": "<one short sentence>"}
- score 1.0 = the reply clearly satisfies the criterion
- score 0.0 = the reply clearly fails the criterion
- intermediate values for ambiguous cases
Return nothing else — no preamble, no markdown.`);
    expect(judgeCalls[0].prompt).toBe('Reply:\n<<<\nThe weather is fine.\n>>>\n\nCriterion:\n<<<\nmentions the weather\n>>>');
    expect(judgeCalls[0].maxTokens).toBe(256);
    expect(out).toMatchObject({ state: 'APPLIED', evaluated: true, score: 1, rationale: 'clear' });
  });

  it('no numeric score is unevaluated, never a fail; a replay returns the stored verdict without a second call', async () => {
    await fakeTurn();
    await fakeJudge(() => ({ text: 'I think it is fine.', tokensIn: 5, tokensOut: 5, provider: 'openai', model: 'gpt-x' }));
    const chatId = await startChat(admin.id);
    const t = await turn(ctxFor(admin.id), chatId, 'Hi', 'pk2');
    const out = await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'x', 'pj2');
    expect(out).toMatchObject({ evaluated: false, score: null, rationale: 'judge unreachable (non-JSON response)' });
    const again = await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'x', 'pj2');
    expect(again).toMatchObject({ replayed: true, judgeId: out.judgeId, evaluated: false });
    expect(judgeCalls).toHaveLength(1);
  });
});

describe('#1418 A9 — no platform-key fallback', () => {
  async function expectRefusedNoCall(chatId: string, userId: string) {
    const e = await refusal(() => turn(ctxFor(userId), chatId, 'Hi', `a9-${generateId()}`));
    expect(e?.extensions?.code).toBe('NoAiConfigAvailableError');
    expect(turnCalls).toHaveLength(0);
    expect(await (db as Any).chatTurn.count()).toBe(0);
    return e;
  }

  it('a config-less chat, one whose walk reaches the platform config, and one whose App config has no stored key are refused alike', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    await db.aiServiceConfig.delete({ where: { id: config.id } });
    const none = await expectRefusedNoCall(chatId, alice.id);
    const server = await db.hadronServer.create({ data: { id: generateId(), url: 'https://h1418.test' } });
    await db.aiServiceConfig.create({ data: { name: 'default', hadronServerId: server.id, provider: 'openai', model: 'gpt-x', apiKeyEncrypted: encryptToken('platform-key') } });
    const platform = await expectRefusedNoCall(chatId, alice.id);
    expect(platform).toEqual(none);
    await db.aiServiceConfig.create({ data: { name: 'default', appId: app.id, provider: 'openai', model: 'gpt-x' } });
    const keyless = await expectRefusedNoCall(chatId, alice.id);
    expect(keyless).toEqual(none);
  });

  it('only an organization\'s App with an Agent no person owns is served', async () => {
    const { isOrgServedChat } = await import('../../../controller/operations/chatTurn.js');
    const orgApp = { organizationId: 'o', ownerUserId: null };
    const orgAgent = { ownerUserId: null };
    const served = (app: Any, agent: Any) => isOrgServedChat({ app, agent });
    expect(served(orgApp, orgAgent)).toBe(true);
    expect(served(orgApp, { ownerUserId: 'u' })).toBe(false);
    expect(served({ organizationId: 'o', ownerUserId: 'u' }, orgAgent)).toBe(false);
    expect(served({ organizationId: null, ownerUserId: 'u' }, orgAgent)).toBe(false);
    expect(served(null, orgAgent)).toBe(false);
    expect(served(orgApp, null)).toBe(false);
  });

  it('a chat of a person\'s own Agent is refused in v1, even with a stored-key App config', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    // The Agent becomes a person's own (as the #4046 licence pins do); the App's stored-key config is still there.
    await db.agent.update({ where: { id: agent.id }, data: { organizationId: null, ownerUserId: alice.id } });
    await db.memory.update({ where: { id: agent.systemMemoryId }, data: { organizationId: null, ownerUserId: alice.id } });
    await expectRefusedNoCall(chatId, alice.id);
    await db.agent.update({ where: { id: agent.id }, data: { organizationId: org.id, ownerUserId: null } });
    await db.memory.update({ where: { id: agent.systemMemoryId }, data: { organizationId: org.id, ownerUserId: null } });
    // Control: the same chat is served again once the Agent is the organization's.
    expect((await turn(ctxFor(alice.id), chatId, 'Hi', 'a9-control')).state).toBe('APPLIED');
  });
});

describe('#1418 A5 — encrypting a memory leaves no plaintext stored answer behind', () => {
  const PLAIN = { displayMessage: 'SYNTHETIC-PLAIN-ANSWER' };
  const row = (chatRootNodeId: string, clientKey: string, result: unknown) => db.chatTurn.create({ data: {
    id: generateId(), chatRootNodeId, userId: alice.id, kind: 'TURN', clientKey, state: 'APPLIED', result: result as never,
  } });
  const rootIn = (memoryId: string) => db.node.create({ data: { id: generateId(), memoryId, loc: 'chats:enc', name: 'enc', nodeType: 'record', content: 'x', data: {} } });

  it('encryptMemory clears a plaintext answer, keeps one already sealed under the key, and keeps both rows', async () => {
    const key = generateDataKey();
    const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `org-1418:enc-${generateId()}`, name: 'enc', class: 'private', userId: alice.id, createdBy: alice.id, userMemoryOfAgentId: agent.id } });
    const root = await rootIn(memory.id);
    const sealed = encryptNodeFieldsWithKey({ data: { displayMessage: 'already sealed' } }, key).data;
    const plain = await row(root.id, 'plain', PLAIN);
    const kept = await row(root.id, 'sealed', sealed);
    await encryptWithSecret({}, { memoryRef: memory.id, dataKey: key.raw.toString('base64') }, { db, userId: alice.id, roles: ['ADMIN'], portalHumanUserId: alice.id } as Context);
    expect(await db.chatTurn.findUniqueOrThrow({ where: { id: plain.id } })).toMatchObject({ result: null, state: 'APPLIED' });
    expect((await db.chatTurn.findUniqueOrThrow({ where: { id: kept.id } })).result).toEqual(sealed);
  });

  it('anonymous promotion clears a plaintext answer in its own transaction, before the completion pass', async () => {
    const key = generateDataKey();
    const anonApp = await db.app.create({ data: { id: generateId(), name: 'promo1418', urn: `org-1418:promo-${generateId()}`, organizationId: org.id, identifyUserMethod: 'SECRET', createUserPermission: 'IMPLICIT', appAgents: { create: { agentId: agent.id } } } });
    const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, appId: anonApp.id, userMemoryOfAgentId: agent.id, userId: null, createdBy: null, class: 'app', anonymousExpiresAt: new Date(Date.now() + 86_400_000), urn: `org-1418:anon-${generateId()}`, name: 'anon' } });
    const root = await rootIn(memory.id);
    const plain = await row(root.id, 'plain', PLAIN);
    // The completion pass that follows the promotion would clear it too: stub it, so only the promotion's own commit counts.
    const completion = vi.spyOn(memoryMutations, 'encryptMemory').mockResolvedValue(undefined as never);
    await withTestOperationKey(key.raw.toString('base64'), anonApp.id, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memory.id, externalUserId: 'promo-1418' } as never, { db, appId: anonApp.id, roles: [] } as Context));
    expect(completion).toHaveBeenCalled();
    expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).isEncrypted).toBe(true);
    expect((await db.chatTurn.findUniqueOrThrow({ where: { id: plain.id } })).result).toBeNull();
  });
});

describe('#1418 a result is sealed under the memory\'s encryption state at the time it is stored', () => {
  const PLAIN = 'SYNTHETIC-LATE-ANSWER';
  /** Encryption commits while the request is in flight: it holds the memory row, as encryptMemory's flip does. */
  async function encryptWhileHeld(chatId: string): Promise<{ done: Promise<unknown> }> {
    const { memoryId } = await chatNodeByLocOrThrow(db, chatId);
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const done = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
      await tx.memory.update({ where: { id: memoryId }, data: { isEncrypted: true } });
      locked();
      await new Promise((r) => setTimeout(r, 750));
    }, { timeout: 10_000 });
    await isLocked;
    // Wrapped: returning the promise itself would make this function wait for the commit.
    return { done };
  }

  it('judge: encryption that commits during the call leaves no plaintext verdict', async () => {
    await fakeTurn();
    const chatId = await startChat(admin.id);
    const t = await turn(ctxFor(admin.id), chatId, 'Hi', 'late-t');
    let encrypting!: Promise<unknown>;
    await fakeJudge(async () => {
      encrypting = (await encryptWhileHeld(chatId)).done;
      return { text: `{"score": 1, "rationale": "${PLAIN}"}`, tokensIn: 1, tokensOut: 1, provider: 'openai', model: 'gpt-x' };
    });
    await judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'late-j');
    await encrypting;
    const row = await db.chatTurn.findFirstOrThrow({ where: { clientKey: 'late-j' } });
    expect(row.state).toBe('APPLIED');
    expect(JSON.stringify(row.result)).not.toContain(PLAIN);
  });

  it('turn: encryption that commits after the reply is applied leaves no plaintext answer', async () => {
    await fakeTurn(() => respondCall(PLAIN));
    const chatId = await startChat(alice.id);
    const real = chatMutations.processChatResponse;
    let encrypting!: Promise<unknown>;
    vi.spyOn(chatMutations, 'processChatResponse').mockImplementation(async (...args) => {
      const out = await real(...args);
      encrypting = (await encryptWhileHeld(chatId)).done;
      return out;
    });
    await turn(ctxFor(alice.id), chatId, 'Hi', 'late-turn');
    await encrypting;
    const row = await db.chatTurn.findFirstOrThrow({ where: { clientKey: 'late-turn' } });
    expect(row.state).toBe('APPLIED');
    expect(JSON.stringify(row.result)).not.toContain(PLAIN);
  });
});

describe('#1418 A7 — a thrown reservation holds nothing', () => {
  const used = async () => (await db.quotaCounter.findMany({ where: { action: 'llm.tokens' } })).reduce((n, r) => n + r.used, 0);

  it('turn: the organization reservation throws before any write: the App\'s tokens and the key are given back', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    orgReserve.throwOnCall = 1;
    await expect(turn(ctxFor(alice.id), chatId, 'Hi', 'throw-1')).rejects.toThrow('synthetic counter fault');
    expect(await used()).toBe(0);
    expect(await db.chatTurn.count()).toBe(0);
    expect(turnCalls).toHaveLength(0);
  });

  it('turn: the organization reservation throws on the top-up: nothing stays held and the turn does not stay in flight', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    // A system prompt far over the pre-write estimate forces the top-up.
    await db.node.update({ where: { loc_memoryId: { loc: 'prompts:intake:scope', memoryId: agent.systemMemoryId } }, data: { content: 'p'.repeat(200_000) } });
    orgReserve.throwOnCall = 2;
    await expect(turn(ctxFor(alice.id), chatId, 'Hi', 'throw-2')).rejects.toThrow('synthetic counter fault');
    expect(orgReserve.calls).toBe(2);
    expect(await used()).toBe(0);
    expect((await db.chatTurn.findFirstOrThrow({ where: { clientKey: 'throw-2' } })).state).toBe('FAILED');
    expect(turnCalls).toHaveLength(0);
  });

  it('judge: the organization reservation throws: the App\'s tokens and the key are given back', async () => {
    await fakeTurn();
    await fakeJudge();
    const chatId = await startChat(admin.id);
    const t = await turn(ctxFor(admin.id), chatId, 'Hi', 'throw-j0');
    const before = await used();
    orgReserve.calls = 0;
    orgReserve.throwOnCall = 1;
    await expect(judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'throw-j')).rejects.toThrow('synthetic counter fault');
    expect(await used()).toBe(before);
    expect(await db.chatTurn.count({ where: { kind: 'JUDGE' } })).toBe(0);
  });
});

describe('#1418 A4 — each arm of the spending principal and the chat gate', () => {
  it('an impersonating, a run and an App-key principal that carry a participant\'s userId and roles are each refused', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const missing = await refusal(() => turn(ctxFor(alice.id), 'chats:does-not-exist-1418', 'Hi', 'arm-0'));
    const arms: Array<[string, Context]> = [
      ['impersonation', { ...ctxFor(alice.id), impersonation: { actorUserId: admin.id, orgId: org.id } as never }],
      ['run principal', { ...ctxFor(alice.id), clientId: 'run:1418' } as Context],
      ['app key id', { ...ctxFor(alice.id), appKeyId: 'appkey-1418' }],
      ['app id', { ...ctxFor(alice.id), appId: app.id }],
    ];
    for (const [label, ctx] of arms) {
      expect({ label, e: await refusal(() => turn(ctx, chatId, 'Hi', `arm-${label}`)) }).toEqual({ label, e: missing });
    }
    expect(turnCalls).toHaveLength(0);
  });

  it('a caller refused the chat\'s write gate gets the missing-chat answer on both mutations', async () => {
    await fakeTurn();
    await fakeJudge();
    const chatId = await startChat(admin.id);
    const t = await turn(ctxFor(admin.id), chatId, 'Hi', 'wg-setup');
    writeGate.deny = true;
    const a = await refusal(() => turn(ctxFor(admin.id), chatId, 'Hi', 'wg-turn'));
    const b = await refusal(() => judge(ctxFor(admin.id), chatId, t.assistantMessageId, 'ok', 'wg-judge'));
    expect(a?.extensions?.code).toBe('CHAT_NOT_FOUND');
    expect(b?.extensions?.code).toBe('CHAT_NOT_FOUND');
    expect(judgeCalls).toHaveLength(0);
  });

  it('the judge does not load a message from another memory, even at a loc under this chat', async () => {
    await fakeTurn();
    await fakeJudge();
    const chatId = await startChat(admin.id);
    const other = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `org-1418:other-${generateId()}`, name: 'other', class: 'knowledge' } });
    const foreign = await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: `${chatId}:messages:1-aaaaaaaa-assistant`, name: '1-assistant', nodeType: 'record', content: 'SYNTHETIC-FOREIGN', data: { role: 'assistant' } } });
    const e = await refusal(() => judge(ctxFor(admin.id), chatId, foreign.id, 'ok', 'foreign'));
    expect(e?.extensions?.code).toBe('CHAT_NOT_FOUND');
    expect(judgeCalls).toHaveLength(0);
  });
});

describe('#1418 A1/A3 — a turn keeps its key and its place until it is finished', () => {
  const userMessages = async (chatId: string) => {
    const chat = await chatNodeByLocOrThrow(db, chatId);
    return db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` } } });
  };
  const ageRow = (clientKey: string) => db.$executeRaw`UPDATE chat_turns SET updated_at = (now() AT TIME ZONE 'UTC') - interval '10 minutes' WHERE client_key = ${clientKey}`;

  it('a send that fails after the user message is written keeps the key: the same key never writes it twice', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const real = db.node.findMany.bind(db.node);
    const spy = vi.spyOn(db.node, 'findMany').mockImplementation(((args: Any) => {
      if (args?.take === 50) return Promise.reject(new Error('synthetic history fault'));
      return real(args);
    }) as never);
    await expect(turn(ctxFor(alice.id), chatId, 'Hi', 'pc-1')).rejects.toThrow('synthetic history fault');
    spy.mockRestore();
    expect(await userMessages(chatId)).toBe(1);
    const again = await turn(ctxFor(alice.id), chatId, 'Hi', 'pc-1');
    expect(again).toMatchObject({ state: 'FAILED', replayed: true });
    expect(await userMessages(chatId)).toBe(1);
    expect(turnCalls).toHaveLength(0);
  });

  it('a turn still applying its reply is not expired by age: a second turn stays BUSY', async () => {
    const deps = await seam();
    const prev = deps.heartbeatMs;
    deps.heartbeatMs = 50;
    restore.push(() => { deps.heartbeatMs = prev; });
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const real = chatMutations.processChatResponse;
    let second: Any = null;
    vi.spyOn(chatMutations, 'processChatResponse').mockImplementationOnce(async (...args) => {
      await ageRow('slow-1');
      await new Promise((r) => setTimeout(r, 400));
      second = await refusal(() => turn(ctxFor(carol.id), chatId, 'Me too', 'slow-2'));
      return real(...args);
    });
    expect((await turn(ctxFor(alice.id), chatId, 'Hi', 'slow-1')).state).toBe('APPLIED');
    expect(second?.extensions?.code).toBe('CHAT_TURN_BUSY');
  });

  it('a turn already expired when the reply arrives applies nothing and stays UNKNOWN', async () => {
    await fakeTurn(async () => {
      await db.chatTurn.updateMany({ where: { clientKey: 'fence-1' }, data: { state: 'UNKNOWN', errorCode: 'TURN_ABANDONED' } });
      return respondCall('late');
    });
    const chatId = await startChat(alice.id);
    const apply = vi.spyOn(chatMutations, 'processChatResponse');
    const out = await turn(ctxFor(alice.id), chatId, 'Hi', 'fence-1');
    expect(out.state).toBe('UNKNOWN');
    expect(apply).not.toHaveBeenCalled();
    expect(await userMessages(chatId)).toBe(1);
  });

  it('a turn expired while applying is not written back to APPLIED', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const real = chatMutations.processChatResponse;
    vi.spyOn(chatMutations, 'processChatResponse').mockImplementationOnce(async (...args) => {
      const out = await real(...args);
      await db.chatTurn.updateMany({ where: { clientKey: 'fence-2' }, data: { state: 'UNKNOWN', errorCode: 'TURN_ABANDONED' } });
      return out;
    });
    const out = await turn(ctxFor(alice.id), chatId, 'Hi', 'fence-2');
    expect(out).toMatchObject({ state: 'UNKNOWN', response: null });
    expect((await db.chatTurn.findFirstOrThrow({ where: { clientKey: 'fence-2' } })).state).toBe('UNKNOWN');
  });

  it('a user message that commits but whose acknowledgement is lost keeps the key: the same key never writes it twice', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    Object.assign(chatRootFault, { appends: 0, lostAck: 1 });
    await expect(turn(ctxFor(alice.id), chatId, 'Hi', 'ack-1')).rejects.toThrow('synthetic lost acknowledgement');
    chatRootFault.lostAck = 0;
    expect(await userMessages(chatId)).toBe(1);
    const again = await turn(ctxFor(alice.id), chatId, 'Hi', 'ack-1');
    expect(again).toMatchObject({ state: 'FAILED', replayed: true });
    expect(await userMessages(chatId)).toBe(1);
    expect(turnCalls).toHaveLength(0);
  });

  it('a user message whose transaction rolled back gives the key back: the same key then runs once', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    Object.assign(chatRootFault, { appends: 0, rollBack: 1 });
    await expect(turn(ctxFor(alice.id), chatId, 'Hi', 'rb-1')).rejects.toThrow('synthetic fault inside the message transaction');
    chatRootFault.rollBack = 0;
    expect(await userMessages(chatId)).toBe(0);
    expect(await db.chatTurn.count({ where: { clientKey: 'rb-1' } })).toBe(0);
    const again = await turn(ctxFor(alice.id), chatId, 'Hi', 'rb-1');
    expect(again).toMatchObject({ state: 'APPLIED', replayed: false });
    expect(await userMessages(chatId)).toBe(2);
  });

  it('a turn whose claim expired while its reply waited applies nothing, though its renewals had stopped', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const real = chatMutations.processChatResponse;
    let second: Any = null;
    // The default heartbeat (15 s) never fires here: the first turn's claim ages out as it would with failing renewals.
    vi.spyOn(chatMutations, 'processChatResponse').mockImplementationOnce(async (...args) => {
      await ageRow('lease-1');
      second = await turn(ctxFor(carol.id), chatId, 'Me too', 'lease-2');
      return real(...args);
    });
    const first = await turn(ctxFor(alice.id), chatId, 'Hi', 'lease-1');
    expect(second).toMatchObject({ state: 'APPLIED' });
    expect(first).toMatchObject({ state: 'UNKNOWN', response: null, assistantMessageId: null });
    // Two user messages and the second turn's reply: the first turn's reply was not written.
    expect(await userMessages(chatId)).toBe(3);
  });

  it('a turn expired before its user message is written writes nothing and answers UNKNOWN', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const real = chatMutations.sendChatMessage;
    vi.spyOn(chatMutations, 'sendChatMessage').mockImplementationOnce(async (...args) => {
      await db.chatTurn.updateMany({ where: { clientKey: 'lease-0' }, data: { state: 'UNKNOWN', errorCode: 'TURN_ABANDONED' } });
      return real(...args);
    });
    const out = await turn(ctxFor(alice.id), chatId, 'Hi', 'lease-0');
    expect(out).toMatchObject({ state: 'UNKNOWN', replayed: true, response: null });
    expect(await userMessages(chatId)).toBe(0);
    expect(turnCalls).toHaveLength(0);
    expect(await db.chatTurn.count({ where: { clientKey: 'lease-0' } })).toBe(1);
  });

  it('a turn expired between its user message and the model call makes no call and holds no tokens', async () => {
    await fakeTurn();
    const chatId = await startChat(alice.id);
    const real = chatMutations.sendChatMessage;
    vi.spyOn(chatMutations, 'sendChatMessage').mockImplementationOnce(async (...args) => {
      const out = await real(...args);
      await db.chatTurn.updateMany({ where: { clientKey: 'lease-5' }, data: { state: 'UNKNOWN', errorCode: 'TURN_ABANDONED' } });
      return out;
    });
    const out = await turn(ctxFor(alice.id), chatId, 'Hi', 'lease-5');
    expect(out).toMatchObject({ state: 'UNKNOWN', response: null });
    expect(turnCalls).toHaveLength(0);
    const counters = await db.quotaCounter.findMany({ where: { action: 'llm.tokens' } });
    expect(counters.length).toBeGreaterThan(0);
    for (const c of counters) expect(c.used).toBe(0);
  });

  it('a claim lost between two writes of one reply stops the later write', async () => {
    await fakeTurn(() => respondCall('drifting', { onTrack: false, offTrackReason: 'lost-claim-probe' }));
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    const real = chatMutations.processChatResponse;
    vi.spyOn(chatMutations, 'processChatResponse').mockImplementationOnce(async (...args) => {
      chatRootFault.beforeRootUpdate = async () => {
        await db.chatTurn.updateMany({ where: { clientKey: 'lease-3' }, data: { state: 'UNKNOWN', errorCode: 'TURN_ABANDONED' } });
      };
      return real(...args);
    });
    const out = await turn(ctxFor(alice.id), chatId, 'Hi', 'lease-3');
    expect(out).toMatchObject({ state: 'UNKNOWN', response: null });
    // The reply's off-track reason is kept with the chat's engine state: the fenced update must not have landed.
    const engine = await db.chatRootEngineState.findUnique({ where: { chatRootNodeId: chat.id } });
    expect(JSON.stringify(engine?.state ?? null)).not.toContain('lost-claim-probe');
  });

  it('control: a reply applied under a held claim does record its off-track reason', async () => {
    await fakeTurn(() => respondCall('drifting', { onTrack: false, offTrackReason: 'held-claim-probe' }));
    const chatId = await startChat(alice.id);
    const chat = await chatNodeByLocOrThrow(db, chatId);
    expect((await turn(ctxFor(alice.id), chatId, 'Hi', 'lease-4')).state).toBe('APPLIED');
    const engine = await db.chatRootEngineState.findUnique({ where: { chatRootNodeId: chat.id } });
    expect(JSON.stringify(engine?.state ?? null)).toContain('held-claim-probe');
  });
});
