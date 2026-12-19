import { callSettingsFor } from '../../lib/llm/callSettings.js';
import { CHAT_LIMIT_MAXIMUMS, effectiveChatLimits, type ChatLimits } from '../../lib/chatTurnLimits.js';
/**
 * hadron-server#1418 — the server-owned chat turn (`runChatTurn`) and judge (`judgeChatReply`): the model call runs on
 * the server, and the config's key never leaves it.
 *
 * Holger's six rulings of 2026-11-11 (issue comment 6794472861), as the CHECKED body restates them:
 *  1. one synchronous mutation per turn and per judge, ONE model call each;
 *  2. a client key per (chat, caller); PENDING -> RUNNING -> APPLIED / FAILED / UNKNOWN is persisted BEFORE the call, a
 *     replay returns the stored row, UNKNOWN is never re-sent;
 *  3. at most one in-flight turn per chat, held by the persisted row (no transaction spans the call), else
 *     `CHAT_TURN_BUSY` (`retryable: true`);
 *  4. platform maximums: input 8,000 chars; history the newest 50 messages and 32,000 chars; output 2,048 tokens (judge
 *     256); model call 45 s, request 60 s; judge criterion 2,000 and judged reply 8,000 chars;
 *  5. signed-in chat participants only (no App key, impersonation, run principal or anonymous caller), the judge only
 *     for the Agent's author or admin; the config resolves in the chat's own App/Agent and must be a stored-key App,
 *     Agent or Org config (never the platform's, never a person's Agent or App);
 *  6. 10 turns and 10 judges per minute per user and App; the App's and organization's daily `llm.tokens` reserved before
 *     the call and settled to actual use; one UsageEvent per attempt (`chat-turn` / `chat-judge`).
 *
 * The turn reuses the bring-your-own-LLM path unchanged: `sendChatMessage` compiles the input (and writes the user
 * message), `processChatResponse` applies the reply (hrn:node:hadronmemory.com:specs:cor:cht:020:01). Retrieval (#3951)
 * is not run yet.
 */
import { GraphQLError } from 'graphql';
import { requireMemoryWriteAccess, type Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { chatMutations, type ChatTurnFence } from '../../api/graphql/schema/resolvers.mutation.chat.js';
import { chatLocFilter, pickChatNode } from '../../lib/chatLoc.js';
import { chatNotFoundError } from '../../lib/chatNotFound.js';
import { resolveChatHomeAgent } from '../../lib/chatHomeAgent.js';
import { translateSessionExpired } from '../../lib/channels.js';
import { decryptNodeFields, encryptNodeFields, getMemoryEncryptionInfo, type MemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { canJudgeAgentChat } from '../../lib/auth/managedSystemMemory.js';
import { DEFAULT_AI_CONFIG_NAME, NoAiConfigAvailableError, resolveAiConfigWithFallback, type ResolvedAiConfig } from '../../lib/aiConfig.js';
import { normalizeChatAiConfigChoice, pinnedConfigFor } from '../../../chatbot/lib/chatbotAiConfig.js';
import { rethrowAiConfigTyped } from '../../api/graphql/schema/resolvers.helpers.aiConfig.js';
import { chatToolChoiceFor, RESPOND_ONCE_INSTRUCTION, sdkToolChoiceFor } from '../../lib/llm/chatToolChoice.js';
import {
  assertModelBuildable,
  generateChatTurn,
  generateJudgeText,
  LlmInvocationError,
  LlmOutcomeUnknownError,
  providerSupportsTools,
  type ChatProbeResult,
  type ChatTurnMessage,
  type ChatTurnRequest,
  type LlmResult,
} from '../../lib/llm/index.js';
import { recordLlmUsage } from '../../../billing/lib/metering/index.js';
import { defaultQuotaLimit, reserveQuota, settleReservation } from '../../jobs/appRuns.js';
import { admitChatTurnRate, CHAT_JUDGE_CLASS, CHAT_TURN_CLASS } from '../../../auth/lib/rateLimit/index.js';
import { decryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { generateId } from '../../../../shared/lib/id.js';
import { secretsOf } from './testAiServiceConfig.js';
import { chatHasLiveMessage } from '../../lib/chatRoot.js';
import type { ChatTurn, ChatTurnKind, Prisma } from '../../../../generated/prisma/index.js';

/** Holger's ruling 4 (2026-11-11): platform maximums, fixed in v1 (the "set lower" setting is #6103). */
export const CHAT_TURN_LIMITS = {
  ...CHAT_LIMIT_MAXIMUMS,
  criterionChars: 2_000,
  judgedReplyChars: 8_000,
  /** A row still in flight this long after its last change can no longer be running (request deadline + margin): UNKNOWN. */
  staleAfterSeconds: 75,
  clientKeyChars: 200,
} as const;

/**
 * The model calls, replaceable in tests (a fake provider; no real provider is ever called by the suite). Production
 * code never reassigns them.
 */
export const chatTurnDeps: {
  generateTurn: (resolved: ResolvedAiConfig, req: ChatTurnRequest) => Promise<ChatProbeResult>;
  generateJudge: (resolved: ResolvedAiConfig, req: { system: string; prompt: string; maxTokens: number; timeoutMs: number }) => Promise<LlmResult>;
  preflight: (resolved: ResolvedAiConfig) => void;
  now: () => number;
  /** How often a turn still being served renews its claim, well inside the expiry bound. */
  heartbeatMs: number;
} = {
  heartbeatMs: 15_000,
  generateTurn: generateChatTurn,
  generateJudge: generateJudgeText,
  preflight: assertModelBuildable,
  now: () => Date.now(),
};

/** Verbatim the portal judge's system text (hadron-portal `llm-judge.ts`), so a verdict means the same (A8). */
export const JUDGE_SYSTEM = `You are a strict evaluator. Given a chatbot reply and a criterion, respond with ONLY a JSON object of the form:
{"score": <number 0..1>, "rationale": "<one short sentence>"}
- score 1.0 = the reply clearly satisfies the criterion
- score 0.0 = the reply clearly fails the criterion
- intermediate values for ambiguous cases
Return nothing else — no preamble, no markdown.`;

export function judgeUserMessage(reply: string, criterion: string): string {
  return `Reply:\n<<<\n${reply}\n>>>\n\nCriterion:\n<<<\n${criterion}\n>>>`;
}

type State = ChatTurn['state'];

export interface ChatTurnOutcome {
  turnId: string;
  state: State;
  replayed: boolean;
  response: Record<string, unknown> | null;
  assistantMessageId: string | null;
  errorCode: string | null;
}

export interface ChatJudgeOutcome {
  judgeId: string;
  state: State;
  replayed: boolean;
  evaluated: boolean;
  score: number | null;
  rationale: string | null;
  errorCode: string | null;
}

/** #1418 A3/A10: a second turn while one is in flight. Retryable: the chat takes the next turn once this one ends. */
function busyError(): GraphQLError {
  return new GraphQLError('Another turn is running in this chat; try again when it has finished.', {
    extensions: { code: 'CHAT_TURN_BUSY', retryable: true },
  });
}

function badInput(message: string, field: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT', field } });
}

function quotaExceeded(): GraphQLError {
  return new GraphQLError("The daily token allowance of this chat's App or organization is used up.", {
    extensions: { code: 'QUOTA_EXCEEDED' },
  });
}

/**
 * #1418 A9: no usable config. One answer for a chat with no config, one whose walk reaches the platform's own config,
 * one whose config has no stored key and one of a person's Agent or App: nothing here says which.
 */
function noConfigError(): GraphQLError {
  const e = new NoAiConfigAvailableError(DEFAULT_AI_CONFIG_NAME, 'this chat');
  return new GraphQLError(e.message, { extensions: { code: e.name } });
}

/** Ruling 5: only a signed-in person acting as themself may spend; every other caller gets the missing-chat answer. */
function requireSpendingPerson(ctx: Context): string {
  const roles = ctx.roles ?? [];
  if (!ctx.userId || ctx.impersonation || ctx.appId || ctx.appKeyId || isRunPrincipal(ctx) || roles.length === 0) {
    throw chatNotFoundError();
  }
  return ctx.userId;
}

function validateClientKey(clientKey: string): void {
  if (typeof clientKey !== 'string' || clientKey.length === 0 || clientKey.length > CHAT_TURN_LIMITS.clientKeyChars) {
    throw badInput(`clientKey must be 1 to ${CHAT_TURN_LIMITS.clientKeyChars} characters.`, 'clientKey');
  }
}

interface LocatedChat {
  root: { id: string; loc: string; memoryId: string };
  rootData: Record<string, unknown>;
  memory: { id: string; appId: string | null; class: string; sharedMemoryOfAgentId: string | null; userMemoryOfAgentId: string | null };
  enc: MemoryEncryptionInfo;
  agent: { id: string; systemMemoryId: string | null; organizationId: string | null; ownerUserId: string | null } | null;
  app: { id: string; organizationId: string | null; ownerUserId: string | null } | null;
}

/**
 * The chat, by the same lookup and gate `sendChatMessage` uses (#829 entitlement filter first, then CURRENT write access
 * to the host memory, #1717). Every miss, including a refused write, is the one missing-chat answer (A4).
 */
async function locateChat(ctx: Context, chatId: string): Promise<LocatedChat> {
  const root = pickChatNode(
    await ctx.db.node.findMany({ where: await chatLocFilter(ctx.db, chatId, ctx), orderBy: { createdAt: 'asc' as const }, take: 2 }),
    chatId,
  );
  if (!root) throw chatNotFoundError();
  try {
    await requireMemoryWriteAccess(ctx, root.memoryId);
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code === 'FORBIDDEN') throw chatNotFoundError();
    throw e;
  }
  const memory = await ctx.db.memory.findUnique({
    where: { id: root.memoryId },
    select: { id: true, appId: true, class: true, sharedMemoryOfAgentId: true, userMemoryOfAgentId: true },
  });
  if (!memory) throw chatNotFoundError();
  const enc = await getMemoryEncryptionInfo(ctx.db, root.memoryId);
  if (enc.isEncrypted) translateSessionExpired(enc.id, () => decryptNodeFields(root, enc));
  const { agent } = await resolveChatHomeAgent(ctx.db, memory, ctx, root.id);
  const app = memory.appId
    ? await ctx.db.app.findUnique({ where: { id: memory.appId }, select: { id: true, organizationId: true, ownerUserId: true } })
    : null;
  return {
    root: { id: root.id, loc: root.loc, memoryId: root.memoryId },
    rootData: (root.data as Record<string, unknown> | null) ?? {},
    memory,
    enc,
    agent: agent
      ? { id: agent.id, systemMemoryId: agent.systemMemoryId ?? null, organizationId: agent.organizationId ?? null, ownerUserId: agent.ownerUserId ?? null }
      : null,
    app,
  };
}

/** Ruling 5, v1: only an organization's App serving an Agent no person owns. A person's App or Agent is refused (#1363). */
export function isOrgServedChat(chat: {
  app: { organizationId: string | null; ownerUserId: string | null } | null;
  agent: { ownerUserId: string | null } | null;
}): chat is { app: { organizationId: string; ownerUserId: null }; agent: { ownerUserId: null } } {
  const { app, agent } = chat;
  return !!app?.organizationId && !app.ownerUserId && !!agent && !agent.ownerUserId;
}

/**
 * Ruling 5 / A9: the config the turn would use, in the turn's own order (the chat's pinned choice, else the App's chatbot
 * config, else the `default` walk in the chat's App and Agent, cor:dmo:050:10), accepted only as a stored-key App, Agent
 * or Org config of an organization's chat. Everything else is the one no-config answer, before anything is written.
 */
async function resolveTurnConfig(ctx: Context, chat: LocatedChat): Promise<ResolvedAiConfig> {
  // A person's Agent or App (until #1363): refused in v1, whatever config it has.
  if (!isOrgServedChat(chat)) throw noConfigError();
  let resolved: ResolvedAiConfig;
  const pinned = await pinnedConfigFor(ctx.db, chat.app.id, chat.rootData.aiConfigChoice);
  if (pinned) {
    resolved = { config: pinned, ownerType: 'APP', toolChoice: chatToolChoiceFor(pinned.provider, pinned.model) };
  } else {
    try {
      resolved = await resolveAiConfigWithFallback(ctx.db, DEFAULT_AI_CONFIG_NAME, { appId: chat.app.id, agentId: chat.agent.id });
    } catch (e) {
      if (e instanceof NoAiConfigAvailableError) throw noConfigError();
      throw e;
    }
  }
  if (resolved.ownerType === 'HADRON_SERVER' || !resolved.config.apiKeyEncrypted) throw noConfigError();
  return resolved;
}

/** The stored key and its parts, to redact from anything the model returns. Unreadable: the preflight refuses it. */
function keySecrets(resolved: ResolvedAiConfig): string[] {
  try {
    return secretsOf(resolved.config.apiKeyEncrypted ? decryptToken(resolved.config.apiKeyEncrypted) : null);
  } catch {
    return [];
  }
}

function redact(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join('[redacted]');
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redact(v, secrets)]));
  }
  return value;
}

/** A config that cannot be built (a malformed key, say) is refused before anything is charged or written. */
function preflight(resolved: ResolvedAiConfig): void {
  try {
    chatTurnDeps.preflight(resolved);
  } catch (e) {
    if (!(e instanceof LlmInvocationError)) throw e;
    throw new GraphQLError("This chat's AI configuration cannot be used.", { extensions: { code: 'AI_CONFIG_INVALID' } });
  }
}

/** The turn row's stored answer: encrypted under the memory's key when the memory is encrypted. */
function sealResult(result: Record<string, unknown>, enc: MemoryEncryptionInfo): Prisma.InputJsonValue {
  return translateSessionExpired(enc.id, () => encryptNodeFields({ data: result }, enc).data) as Prisma.InputJsonValue;
}

function openResult(stored: unknown, enc: MemoryEncryptionInfo): Record<string, unknown> | null {
  if (stored == null) return null;
  const holder = { data: stored };
  translateSessionExpired(enc.id, () => decryptNodeFields(holder, enc));
  return (holder.data as Record<string, unknown> | null) ?? null;
}

/**
 * Store a finished row. The result is sealed under the memory's encryption state NOW, not the one read before the model
 * call: the memory row is held FOR SHARE, so an encryption either committed already (we seal, or drop the text when its
 * key is not in this request) or waits for this write and then clears it.
 */
async function storeOutcome(
  db: Context['db'],
  memoryId: string,
  rowId: string,
  data: { state: State; errorCode: string | null; messageId: string | null; result: Record<string, unknown> | null },
): Promise<ChatTurn> {
  const { result, messageId, ...fields } = data;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR SHARE`;
    const enc = await getMemoryEncryptionInfo(tx, memoryId);
    let sealed: Prisma.InputJsonValue | undefined;
    if (result) {
      try {
        sealed = sealResult(result, enc);
      } catch (e) {
        if (!(e instanceof GraphQLError)) throw e;
      }
    }
    // Fenced: a row already expired (or otherwise finished) is never written back.
    await tx.chatTurn.updateMany({
      where: { id: rowId, state: { in: ['PENDING', 'RUNNING'] } },
      data: { ...fields, ...(messageId !== null ? { messageId } : {}), ...(sealed !== undefined ? { result: sealed } : {}) },
    });
    return tx.chatTurn.findUniqueOrThrow({ where: { id: rowId } });
  }, { timeout: 15_000 });
}

/** Renew an in-flight claim on the DB clock. False: the row is no longer in flight. */
async function renewClaim(db: Context['db'], id: string): Promise<boolean> {
  return (await db.$executeRaw`UPDATE chat_turns SET updated_at = now() AT TIME ZONE 'UTC' WHERE id = ${id} AND state IN ('PENDING', 'RUNNING')`) === 1;
}

/** The compiled request needs more tokens than the counters have left. Thrown before the send writes anything. */
class TopUpRefused extends Error {
  constructor() { super('chat turn top-up refused'); }
}

/** A write of a turn that no longer holds its claim (it expired). Thrown inside the write's transaction, which rolls back. */
class TurnClaimLostError extends Error {
  constructor() { super('chat turn claim lost'); }
}

/**
 * The fence every write transaction of a turn ends with (`sendChatMessage`, `processChatResponse`): the row is still
 * in flight, and from the first write on it is RUNNING. It commits with the write, so a key whose user message exists
 * is never PENDING (and so never given back), and a turn whose claim expired, renewed or not, writes nothing more.
 * The row lock orders it against the expiry: whichever commits first decides.
 */
function turnFence(rowId: string): ChatTurnFence {
  return async (tx) => {
    const held = await tx.$executeRaw`UPDATE chat_turns SET state = 'RUNNING', updated_at = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE id = ${rowId} AND state IN ('PENDING', 'RUNNING')`;
    if (held !== 1) throw new TurnClaimLostError();
  };
}

/**
 * Renew the claim while `serve` runs: applying the reply has no deadline of its own, so age alone must only expire a
 * turn whose process stopped serving it. A renewal that fails is not retried here: the fence above is the guard.
 */
async function keepingClaim<T>(db: Context['db'], id: string, serve: () => Promise<T>): Promise<T> {
  const beat = setInterval(() => { void renewClaim(db, id).catch(() => undefined); }, chatTurnDeps.heartbeatMs);
  beat.unref();
  try {
    return await serve();
  } finally {
    clearInterval(beat);
  }
}

/** A row in flight past the deadline can no longer be running: it becomes UNKNOWN (never re-sent), judged on the DB clock. */
async function expireStale(db: Prisma.TransactionClient | Context['db'], where: { rootId: string; kind?: ChatTurnKind; id?: string }): Promise<void> {
  const secs = CHAT_TURN_LIMITS.staleAfterSeconds;
  if (where.id) {
    await db.$executeRaw`UPDATE chat_turns SET state = 'UNKNOWN', error_code = 'TURN_ABANDONED', updated_at = (now() AT TIME ZONE 'UTC')
      WHERE id = ${where.id} AND state IN ('PENDING', 'RUNNING') AND updated_at < (now() AT TIME ZONE 'UTC') - make_interval(secs => ${secs})`;
    return;
  }
  await db.$executeRaw`UPDATE chat_turns SET state = 'UNKNOWN', error_code = 'TURN_ABANDONED', updated_at = (now() AT TIME ZONE 'UTC')
    WHERE chat_root_node_id = ${where.rootId} AND kind = ${where.kind}::"ChatTurnKind" AND state IN ('PENDING', 'RUNNING')
      AND updated_at < (now() AT TIME ZONE 'UTC') - make_interval(secs => ${secs})`;
}

async function findByKey(db: Context['db'], rootId: string, userId: string, kind: ChatTurnKind, clientKey: string): Promise<ChatTurn | null> {
  return db.chatTurn.findUnique({ where: { chatRootNodeId_userId_kind_clientKey: { chatRootNodeId: rootId, userId, kind, clientKey } } });
}

/**
 * Ruling 2/3: claim the key, in its own short transaction under the chat's advisory lock. A TURN refuses while another
 * TURN of the chat is in flight; a stale one becomes UNKNOWN first. Returns the existing row for a replay.
 */
async function claim(db: Context['db'], rootId: string, userId: string, kind: ChatTurnKind, clientKey: string): Promise<{ row: ChatTurn; claimed: boolean }> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`chat-turn:${rootId}`}, 0))`;
    if (kind === 'TURN') await expireStale(tx, { rootId, kind });
    const existing = await tx.chatTurn.findUnique({ where: { chatRootNodeId_userId_kind_clientKey: { chatRootNodeId: rootId, userId, kind, clientKey } } });
    if (existing) return { row: existing, claimed: false };
    if (kind === 'TURN') {
      const inFlight = await tx.chatTurn.findFirst({ where: { chatRootNodeId: rootId, kind: 'TURN', state: { in: ['PENDING', 'RUNNING'] } }, select: { id: true } });
      if (inFlight) throw busyError();
    }
    const row = await tx.chatTurn.create({ data: { id: generateId(), chatRootNodeId: rootId, userId, kind, clientKey, state: 'PENDING' } });
    return { row, claimed: true };
  });
}

/**
 * A refusal judged after the claim and before any write gives the key back, so the same key may be sent again. False:
 * the row is no longer PENDING (a write committed under it, or it expired), so the key stays spent.
 */
async function releaseClaim(db: Context['db'], id: string): Promise<boolean> {
  return (await db.chatTurn.deleteMany({ where: { id, state: 'PENDING' } })).count === 1;
}

async function markRunning(db: Context['db'], id: string): Promise<boolean> {
  return (await db.chatTurn.updateMany({ where: { id, state: 'PENDING' }, data: { state: 'RUNNING' } })).count === 1;
}

/** One reservation of `amount` tokens on one counter, in the window it landed in. */
interface Holding { kind: 'app' | 'org'; id: string; at: { resetAt: string }; amount: number }

/**
 * Ruling 6 / cor:acl:050:04: reserve on the App's then the organization's daily `llm.tokens` (both must have headroom);
 * the App's is given back when the organization refuses. Null: refused, nothing held.
 */
async function reserveTokens(db: Context['db'], appId: string, orgId: string, amount: number): Promise<Holding[] | null> {
  const appRes = await reserveQuota(db, 'app', appId, 'llm.tokens', defaultQuotaLimit('app', 'llm.tokens'), amount);
  if (!appRes) return null;
  const giveAppBack = () => settleReservation(db, 'app', appId, 'llm.tokens', -amount, appRes);
  let orgRes: Awaited<ReturnType<typeof reserveQuota>>;
  try {
    orgRes = await reserveQuota(db, 'org', orgId, 'llm.tokens', defaultQuotaLimit('org', 'llm.tokens'), amount);
  } catch (e) {
    await giveAppBack();
    throw e;
  }
  if (!orgRes) {
    await giveAppBack();
    return null;
  }
  return [{ kind: 'app', id: appId, at: appRes, amount }, { kind: 'org', id: orgId, at: orgRes, amount }];
}

/**
 * Settle every holding to what was actually spent: the spend is counted in each counter's FIRST reservation's window, and
 * any later top-up is given back in its own window. `spent` 0 gives everything back.
 */
async function settleTokens(db: Context['db'], held: Holding[], spent: number): Promise<void> {
  const firstOf = new Set<string>();
  for (const h of held) {
    const first = !firstOf.has(h.kind);
    firstOf.add(h.kind);
    await settleReservation(db, h.kind, h.id, 'llm.tokens', (first ? spent : 0) - h.amount, h.at);
  }
}

const estimateTokens = (chars: number) => Math.ceil(chars / 4);

/** Ruling 4: the newest messages that fit 50 and 32,000 characters, oldest dropped first; this turn's message always stays. */
export function trimHistory(history: ChatTurnMessage[], limits: ChatLimits = CHAT_LIMIT_MAXIMUMS): ChatTurnMessage[] {
  const out = history.slice(-limits.historyMessages);
  let chars = out.reduce((n, m) => n + m.content.length, 0);
  while (out.length > 1 && chars > limits.historyChars) chars -= out.shift()!.content.length;
  return out;
}

/** #6103: settings are live, not part of the chat's pinned script. */
async function liveLimits(ctx: Context, chat: LocatedChat): Promise<ChatLimits> {
  const [agent, app] = await Promise.all([
    chat.agent ? ctx.db.agent.findUnique({ where: { id: chat.agent.id }, select: { chatTurnLimits: true } }) : null,
    chat.app ? ctx.db.app.findUnique({ where: { id: chat.app.id }, select: { chatTurnLimits: true } }) : null,
  ]);
  return effectiveChatLimits(agent?.chatTurnLimits, app?.chatTurnLimits);
}

function turnOutcome(row: ChatTurn, enc: MemoryEncryptionInfo, replayed: boolean): ChatTurnOutcome {
  return {
    turnId: row.id,
    state: row.state,
    replayed,
    response: row.state === 'APPLIED' ? openResult(row.result, enc) : null,
    assistantMessageId: row.messageId,
    errorCode: row.errorCode,
  };
}

async function replayTurn(ctx: Context, row: ChatTurn, enc: MemoryEncryptionInfo): Promise<ChatTurnOutcome> {
  await expireStale(ctx.db, { rootId: row.chatRootNodeId, id: row.id });
  const fresh = await ctx.db.chatTurn.findUniqueOrThrow({ where: { id: row.id } });
  return turnOutcome(fresh, enc, true);
}

/** The respond input of the one call, or null when the model gave none usable. Plain text counts only with no tool offered. */
function respondInput(out: ChatProbeResult, toolsOffered: boolean): Record<string, unknown> | null {
  if (!toolsOffered) return out.text ? { message: out.text } : null;
  const calls = out.calls.filter((c) => c.name === 'respond');
  if (calls.length !== 1 || calls[0].invalid) return null;
  const input = calls[0].input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  return typeof (input as { message?: unknown }).message === 'string' ? (input as Record<string, unknown>) : null;
}

/**
 * `runChatTurn` (A1-A7, A9, A10; #6226). Order: who may spend; the key; the chat and its gate; a replay; the input;
 * the claim (busy); the welcome empty-chat check; the config and its preflight; the rate; the token reservation
 * (topped up to the compiled request); the user message or welcome preparation under the fence; the one call; usage; settlement; `processChatResponse`; APPLIED.
 * A thrown refusal before the user message gives the claim back; FAILED and UNKNOWN are returned with the turn id, never
 * thrown. A refused top-up (#6531) is one of those: it writes no message, is stored FAILED and keeps the key spent.
 */
export async function runChatTurn(
  ctx: Context,
  { chatId, userMessage, clientKey, aiConfigChoice }: { chatId: string; userMessage?: string | null; clientKey: string; aiConfigChoice?: string | null },
): Promise<ChatTurnOutcome> {
  const started = chatTurnDeps.now();
  const userId = requireSpendingPerson(ctx);
  validateClientKey(clientKey);
  const chat = await locateChat(ctx, chatId);

  const prior = await findByKey(ctx.db, chat.root.id, userId, 'TURN', clientKey);
  if (prior) return replayTurn(ctx, prior, chat.enc);

  const limits = await liveLimits(ctx, chat);
  if (userMessage != null && (typeof userMessage !== 'string' || userMessage.length === 0 || userMessage.length > limits.inputChars)) {
    throw badInput(`userMessage must be nonempty and at most ${limits.inputChars} characters, or null for a welcome.`, 'userMessage');
  }
  const { row, claimed } = await claim(ctx.db, chat.root.id, userId, 'TURN', clientKey);
  if (!claimed) return replayTurn(ctx, row, chat.enc);

  return keepingClaim(ctx.db, row.id, async () => {
    let choice: string | null;
    let resolved: ResolvedAiConfig;
    try {
      // Judge the empty-chat rule only after the access gate, replay and busy claim. The locked check in the write
      // path repeats it, so a concurrent message inserted between these reads cannot be missed.
      if (userMessage == null && await chatHasLiveMessage(ctx.db, chat.root.memoryId, chatId)) {
        throw badInput('Welcome is only available for an empty chat.', 'userMessage');
      }
      choice = aiConfigChoice == null ? null : await normalizeChatAiConfigChoice(ctx.db, chat.app?.id ?? null, aiConfigChoice).catch(rethrowAiConfigTyped);
      resolved = await resolveTurnConfig(ctx, choice === null ? chat : { ...chat, rootData: { ...chat.rootData, aiConfigChoice: choice } });
      preflight(resolved);
    } catch (e) {
      await releaseClaim(ctx.db, row.id);
      throw e;
    }
    return serveTurn(ctx, { chatId, userMessage, aiConfigChoice: choice }, { chat, resolved, userId, appId: chat.app!.id, orgId: chat.app!.organizationId!, row, started, limits });
  });
}

type CompiledRequest = { systemMessage: string; tools: unknown; messageHistory: ChatTurnMessage[] };

/** What the one model call is given. */
function modelRequest(compiled: CompiledRequest, resolved: ResolvedAiConfig, userMessage: string | null | undefined, limits: ChatLimits) {
  const toolsOffered = !!compiled.tools && providerSupportsTools(resolved.config);
  const tools = toolsOffered ? (compiled.tools as ChatTurnRequest['tools']) : null;
  const auto = resolved.toolChoice === 'AUTO';
  const system = toolsOffered && auto ? `${compiled.systemMessage}\n\n${RESPOND_ONCE_INSTRUCTION}` : compiled.systemMessage;
  // The AI SDK refuses an empty messages array. Match the former portal welcome path: this input is sent only to the
  // model and is never written to the chat's transcript (#6226).
  const messages: ChatTurnMessage[] = userMessage == null && compiled.messageHistory.length === 0
    ? [{ role: 'user', content: 'Please begin the conversation.' }]
    : trimHistory(compiled.messageHistory, limits);
  return { system, messages, tools, toolsOffered };
}
type ModelRequest = ReturnType<typeof modelRequest>;

const estimateRequest = ({ system, messages, tools }: ModelRequest, outputTokens: number) => outputTokens +
  estimateTokens(system.length + messages.reduce((n, m) => n + m.content.length, 0) + (tools ? JSON.stringify(tools).length : 0));

/** The claimed turn, from the rate check to the stored outcome. */
async function serveTurn(
  ctx: Context,
  { chatId, userMessage, aiConfigChoice }: { chatId: string; userMessage?: string | null; aiConfigChoice: string | null },
  { chat, resolved, userId, appId, orgId, row, started, limits }: {
    chat: LocatedChat; resolved: Awaited<ReturnType<typeof resolveTurnConfig>>; userId: string; appId: string; orgId: string; row: ChatTurn; started: number; limits: ChatLimits;
  },
): Promise<ChatTurnOutcome> {
  const outputTokens = callSettingsFor(resolved.config, limits.outputTokens).settings.maxOutputTokens ?? limits.outputTokens;
  const fence = turnFence(row.id);
  // Before the user message: a refusal here writes nothing.
  let held: Holding[] | null = null;
  const reserved = outputTokens + estimateTokens((userMessage?.length ?? 0) + limits.historyChars);
  let request: ModelRequest | null = null;
  // #6531: the request's size is known only once it is compiled (the system prompt is unbounded), so `sendChatMessage`
  // hands it over before it writes, and the rest of its tokens are reserved here.
  // It may be called again with a rebuilt request, so only what is not yet held is reserved.
  let covered = reserved;
  const admit = async (compiled: CompiledRequest) => {
    request = modelRequest(compiled, resolved, userMessage, limits);
    const estimate = estimateRequest(request, outputTokens);
    if (estimate <= covered) return;
    const more = await reserveTokens(ctx.db, appId, orgId, estimate - covered);
    if (!more) throw new TopUpRefused();
    held!.push(...more);
    covered = estimate;
  };
  try {
    await admitChatTurnRate(ctx.db, CHAT_TURN_CLASS, { userId, appId });
    held = await reserveTokens(ctx.db, appId, orgId, reserved);
    if (!held) throw quotaExceeded();
    await chatMutations.sendChatMessage({}, { chatId, userMessage: userMessage ?? '', aiConfigChoice, welcome: userMessage == null, turnFence: fence, admit }, ctx);
  } catch (e) {
    if (held) await settleTokens(ctx.db, held, 0);
    // The compiled request did not fit: the turn's stored outcome, so the same key replays it. Nothing was written.
    if (e instanceof TopUpRefused) {
      const stored = await storeOutcome(ctx.db, chat.root.memoryId, row.id, { state: 'FAILED', errorCode: 'QUOTA_EXCEEDED', messageId: null, result: null });
      return turnOutcome(stored, chat.enc, false);
    }
    // The row is PENDING exactly while no write of this send has committed (the fence), whatever this process was told
    // about the commit. Released then; otherwise the key is spent, and the same send never writes its message again.
    if (!(await releaseClaim(ctx.db, row.id))) {
      // Expired before a write of this send could commit: that write rolled back, and the row keeps the expiry's outcome.
      if (e instanceof TurnClaimLostError) return replayTurn(ctx, row, chat.enc);
      await storeOutcome(ctx.db, chat.root.memoryId, row.id, { state: 'FAILED', errorCode: 'INTERNAL_ERROR', messageId: null, result: null });
    }
    throw e;
  }
  const holdings: Holding[] = held!;

  const finish = async (state: State, data: { errorCode?: string | null; result?: Record<string, unknown> | null; messageId?: string | null }) => {
    const result = data.result ?? null;
    const stored = await storeOutcome(ctx.db, chat.root.memoryId, row.id, { state, errorCode: data.errorCode ?? null, messageId: data.messageId ?? null, result });
    // The caller who ran the turn gets its answer even when none could be kept.
    const response = state === 'APPLIED' && stored.state === 'APPLIED' ? result : null;
    return { turnId: stored.id, state: stored.state, replayed: false, response, assistantMessageId: stored.messageId, errorCode: stored.errorCode };
  };

  // `sendChatMessage` admits before every write it makes; a send that did not would have reserved nothing for its request.
  if (!request) {
    await settleTokens(ctx.db, holdings, 0);
    await finish('FAILED', { errorCode: 'INTERNAL_ERROR' });
    throw new Error('chat turn request was never admitted');
  }
  const { system, messages, tools, toolsOffered } = request as ModelRequest;

  const timeoutMs = Math.min(limits.modelCallMs, limits.requestMs - (chatTurnDeps.now() - started));
  if (timeoutMs <= 0) {
    await settleTokens(ctx.db, holdings, 0);
    return finish('FAILED', { errorCode: 'DEADLINE_EXCEEDED' });
  }
  // RUNNING since the user message committed. Expired since: no call is made for it.
  if (!(await renewClaim(ctx.db, row.id))) {
    await settleTokens(ctx.db, holdings, 0);
    return replayTurn(ctx, row, chat.enc);
  }

  let out: ChatProbeResult | null = null;
  let failure: { state: State; code: string } | null = null;
  try {
    out = await chatTurnDeps.generateTurn(resolved, {
      system,
      messages,
      maxTokens: outputTokens,
      timeoutMs,
      tools,
      toolChoice: tools ? sdkToolChoiceFor(resolved.toolChoice) : null,
    });
  } catch (e) {
    if (e instanceof LlmOutcomeUnknownError) failure = { state: 'UNKNOWN', code: 'LLM_OUTCOME_UNKNOWN' };
    else if (e instanceof LlmInvocationError) failure = { state: 'FAILED', code: 'LLM_CALL_FAILED' };
    else {
      // Not the provider's: record the attempt and the settlement, then let it surface. The provider's text is never kept.
      await recordTurnUsage(ctx, chat, resolved, 'chat-turn', 0, 0);
      await settleTokens(ctx.db, holdings, 0);
      await finish('UNKNOWN', { errorCode: 'INTERNAL_ERROR' });
      throw e;
    }
  }
  const spentIn = out?.tokensIn ?? 0;
  const spentOut = out?.tokensOut ?? 0;
  await recordTurnUsage(ctx, chat, resolved, 'chat-turn', spentIn, spentOut);
  await settleTokens(ctx.db, holdings, spentIn + spentOut);
  if (failure) return finish(failure.state, { errorCode: failure.code });

  const input = respondInput(out!, toolsOffered);
  if (!input) return finish('FAILED', { errorCode: 'INVALID_MODEL_RESPONSE' });
  const toolResponse = redact(input, keySecrets(resolved)) as Record<string, unknown>;

  let assistantMessageId: string | null = null;
  // Expired while the model answered (this process stalled past the bound): another turn may hold the chat now.
  if (!(await renewClaim(ctx.db, row.id))) return replayTurn(ctx, row, chat.enc);

  try {
    const response = await chatMutations.processChatResponse(
      {}, { chatId, toolResponse, turnFence: fence, welcomeOnly: userMessage == null, onAssistantMessage: (id) => { assistantMessageId = id; },
        onAssistantMessageInTx: async (tx, id) => { await tx.chatTurn.update({ where: { id: row.id }, data: { messageId: id } }); } }, ctx,
    ) as Record<string, unknown>;
    return finish('APPLIED', { result: response, messageId: assistantMessageId });
  } catch (e) {
    // The claim expired under the reply: the write that met it rolled back, and the row keeps the expiry's outcome.
    if (e instanceof TurnClaimLostError) return replayTurn(ctx, row, chat.enc);
    // The reply was refused or only partly applied (#3514): the turn is recorded FAILED with the code, never re-sent.
    if (!(e instanceof GraphQLError)) {
      await finish('FAILED', { errorCode: 'INTERNAL_ERROR', messageId: assistantMessageId });
      throw e;
    }
    return finish('FAILED', { errorCode: String(e.extensions?.code ?? 'REPLY_NOT_APPLIED'), messageId: assistantMessageId });
  }
}

/** Ruling 6 (cor:dmo:170:05): one usage event per attempt, billed to the App's organization, naming the user. */
async function recordTurnUsage(ctx: Context, chat: LocatedChat, resolved: ResolvedAiConfig, type: 'chat-turn' | 'chat-judge', tokensIn: number, tokensOut: number): Promise<void> {
  await recordLlmUsage(ctx.db, {
    type,
    userId: ctx.userId,
    appId: chat.app?.id ?? null,
    memoryId: chat.root.memoryId,
    billableAccount: { organizationId: chat.app!.organizationId! },
    provider: resolved.config.provider,
    model: resolved.config.model,
    tokensIn,
    tokensOut,
    keyOwnerType: resolved.ownerType,
    createdBy: ctx.userId,
  });
}

/**
 * Parse the judge's answer exactly as the portal judge does (`parseJudgeResponse`): fences stripped, the first balanced
 * object read, the score clamped to 0..1. No numeric score is unevaluated, never a fail.
 */
export function parseJudgeAnswer(raw: string): { score: number | null; rationale: string } {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  const extracted = firstJsonObject(text);
  if (extracted) text = extracted;
  try {
    const parsed = JSON.parse(text) as { score?: unknown; rationale?: unknown };
    const rationale = typeof parsed.rationale === 'string' && parsed.rationale.trim() ? parsed.rationale.trim() : '';
    if (typeof parsed.score !== 'number' || !Number.isFinite(parsed.score)) return { score: null, rationale: 'judge unreachable (no numeric score)' };
    return { score: Math.min(1, Math.max(0, parsed.score)), rationale: rationale || '(no rationale)' };
  } catch {
    return { score: null, rationale: 'judge unreachable (non-JSON response)' };
  }
}

function firstJsonObject(text: string): string | null {
  let depth = 0;
  let start = -1;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start !== -1) return text.slice(start, i + 1);
      if (depth < 0) return null;
    }
  }
  return null;
}

function judgeOutcome(row: ChatTurn, enc: MemoryEncryptionInfo, replayed: boolean): ChatJudgeOutcome {
  return verdictOutcome(row, row.state === 'APPLIED' ? openResult(row.result, enc) : null, replayed);
}

function verdictOutcome(row: ChatTurn, verdict: Record<string, unknown> | null, replayed: boolean): ChatJudgeOutcome {
  const score = typeof verdict?.score === 'number' ? verdict.score : null;
  return {
    judgeId: row.id,
    state: row.state,
    replayed,
    evaluated: score !== null,
    score,
    rationale: typeof verdict?.rationale === 'string' ? verdict.rationale : null,
    errorCode: row.errorCode,
  };
}

/** The assistant message `messageId` of this chat, or the missing-chat answer (another chat's, a user turn, a deleted one). */
async function loadAssistantReply(ctx: Context, chat: LocatedChat, messageId: string): Promise<string> {
  const msg = typeof messageId === 'string' && messageId.length <= 200
    ? await ctx.db.node.findFirst({
        where: { id: messageId, memoryId: chat.root.memoryId, deletedAt: null, loc: { startsWith: `${chat.root.loc}:messages:` } },
        select: { loc: true, content: true, data: true },
      })
    : null;
  if (!msg) throw chatNotFoundError();
  if (chat.enc.isEncrypted) translateSessionExpired(chat.enc.id, () => decryptNodeFields(msg, chat.enc));
  const role = (msg.data as { role?: unknown } | null)?.role;
  const isAssistant = role === 'assistant' || (role == null && (msg.loc.split(':').pop() ?? '').endsWith('-assistant'));
  if (!isAssistant) throw chatNotFoundError();
  return msg.content ?? '';
}

/**
 * `judgeChatReply` (A4, A6-A8): the tester judge on an assistant message of the same chat, for the Agent's author or
 * admin who may also use the chat. One call with the portal judge's text and parser, 256 output tokens.
 */
export async function judgeChatReply(
  ctx: Context,
  { chatId, messageId, criterion, clientKey }: { chatId: string; messageId: string; criterion: string; clientKey: string },
): Promise<ChatJudgeOutcome> {
  const started = chatTurnDeps.now();
  const userId = requireSpendingPerson(ctx);
  validateClientKey(clientKey);
  if (typeof criterion !== 'string' || criterion.length > CHAT_TURN_LIMITS.criterionChars) {
    throw badInput(`criterion must be at most ${CHAT_TURN_LIMITS.criterionChars} characters.`, 'criterion');
  }
  const chat = await locateChat(ctx, chatId);
  // #6715: the judge's prompt holds the reply and the criterion, not the Agent's instructions, so it keeps its answer for a
  // platform admin, on live roles (canJudgeAgentChat), not the instructions' write predicate.
  if (!chat.agent?.systemMemoryId || !(await canJudgeAgentChat(ctx.db, ctx, chat.agent.systemMemoryId))) throw chatNotFoundError();

  const prior = await findByKey(ctx.db, chat.root.id, userId, 'JUDGE', clientKey);
  if (prior) {
    await expireStale(ctx.db, { rootId: chat.root.id, id: prior.id });
    return judgeOutcome(await ctx.db.chatTurn.findUniqueOrThrow({ where: { id: prior.id } }), chat.enc, true);
  }
  const limits = await liveLimits(ctx, chat);
  const reply = await loadAssistantReply(ctx, chat, messageId);
  if (reply.length > CHAT_TURN_LIMITS.judgedReplyChars) {
    throw badInput(`The judged reply is longer than ${CHAT_TURN_LIMITS.judgedReplyChars} characters.`, 'messageId');
  }
  const resolved = await resolveTurnConfig(ctx, chat);
  preflight(resolved);
  const appId = chat.app!.id;
  const orgId = chat.app!.organizationId!;

  const { row, claimed } = await claim(ctx.db, chat.root.id, userId, 'JUDGE', clientKey);
  if (!claimed) return judgeOutcome(row, chat.enc, true);

  const prompt = judgeUserMessage(reply, criterion);
  const judgeOutputTokens = callSettingsFor(resolved.config, limits.judgeOutputTokens).settings.maxOutputTokens ?? limits.judgeOutputTokens;
  const reserved = judgeOutputTokens + estimateTokens(JUDGE_SYSTEM.length + prompt.length);
  let held: Holding[] | null = null;
  try {
    await admitChatTurnRate(ctx.db, CHAT_JUDGE_CLASS, { userId, appId });
    held = await reserveTokens(ctx.db, appId, orgId, reserved);
    if (!held) throw quotaExceeded();
  } catch (e) {
    await releaseClaim(ctx.db, row.id);
    throw e;
  }
  const holdings: Holding[] = held!;

  const finish = async (state: State, data: { errorCode?: string | null; result?: Record<string, unknown> | null }) => {
    const result = data.result ?? null;
    const stored = await storeOutcome(ctx.db, chat.root.memoryId, row.id, { state, errorCode: data.errorCode ?? null, messageId, result });
    return verdictOutcome(stored, state === 'APPLIED' && stored.state === 'APPLIED' ? result : null, false);
  };

  const timeoutMs = Math.min(limits.modelCallMs, limits.requestMs - (chatTurnDeps.now() - started));
  if (timeoutMs <= 0) {
    await settleTokens(ctx.db, holdings, 0);
    return finish('FAILED', { errorCode: 'DEADLINE_EXCEEDED' });
  }
  if (!(await markRunning(ctx.db, row.id))) {
    await settleTokens(ctx.db, holdings, 0);
    return judgeOutcome(await ctx.db.chatTurn.findUniqueOrThrow({ where: { id: row.id } }), chat.enc, true);
  }

  let out: LlmResult | null = null;
  let failure: { state: State; code: string } | null = null;
  try {
    out = await chatTurnDeps.generateJudge(resolved, { system: JUDGE_SYSTEM, prompt, maxTokens: judgeOutputTokens, timeoutMs });
  } catch (e) {
    if (e instanceof LlmOutcomeUnknownError) failure = { state: 'UNKNOWN', code: 'LLM_OUTCOME_UNKNOWN' };
    else if (e instanceof LlmInvocationError) failure = { state: 'FAILED', code: 'LLM_CALL_FAILED' };
    else {
      await recordTurnUsage(ctx, chat, resolved, 'chat-judge', 0, 0);
      await settleTokens(ctx.db, holdings, 0);
      await finish('UNKNOWN', { errorCode: 'INTERNAL_ERROR' });
      throw e;
    }
  }
  const spentIn = out?.tokensIn ?? 0;
  const spentOut = out?.tokensOut ?? 0;
  await recordTurnUsage(ctx, chat, resolved, 'chat-judge', spentIn, spentOut);
  await settleTokens(ctx.db, holdings, spentIn + spentOut);
  if (failure) return finish(failure.state, { errorCode: failure.code });

  const verdict = parseJudgeAnswer(out!.text);
  return finish('APPLIED', { result: redact(verdict, keySecrets(resolved)) as Record<string, unknown> });
}
