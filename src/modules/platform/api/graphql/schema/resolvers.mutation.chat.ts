import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { personalOrgAgentLicenseHolds, personalOrgAgentServeAllowed } from '../../../lib/auth/personalOrgAgentInstall.js';
import { bootPromptRefusal } from '../../../lib/bootPrompt/refusal.js';
import { chatNotFoundError } from '../../../lib/chatNotFound.js';
import { ENGINE_KEYS, engineState, readTurnNames } from '../../../lib/chatRootEngineState.js';
import { appInstallationWhere } from '../../../lib/appInstallations.js';
// chatMutations — extracted from resolvers.ts Mutation (split step 2). No behavior change.
import { assertAuthoring, attestedAuthoring, authoringFromRequest } from '../../../../core/lib/authoringAttestation.js';
import { authoredContentChanged, clearNodeAuthorship } from '../../../../core/lib/nodeAuthorship.js';
import { PendingEdgeCountRepairs } from '../../../../core/lib/pendingEdgePromotion.js';
import {
  buildNodeRevisionSnapshot,
  createNodeRevision,
  diffNodeChanges,
  editorFromAuth,
  ensureCurrentNodeRevisionInTransaction,
  revisionStateHashRefreshMarker,
} from '../../../../core/lib/nodeRevisionSnapshot.js';
import { isDeepStrictEqual } from 'node:util';
import { clientReportedChatModel } from '../../../lib/bootPrompt/chatModel.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { lockAncestorsForCreateMany, lockLocForWrite, lockPathForCreateUnder } from '../../../../core/lib/nodeSubtreeLock.js';
import {
  DATA_HOST_MEMORY_SELECT,
  declaredMemoryWideFields,
  isMultiHumanChatHost,
  mergeTurnExtraction,
} from '../../../../core/lib/memoryDataView.js';
import {
  appendChatMessage,
  chatHasLiveMessage,
  updateChatRootData,
  withChatRootLock,
  type ChatTxRunner,
} from '../../../lib/chatRoot.js';
import { mintMemoryUrnV2 } from '../../../../core/lib/mintMemoryUrnV2.js';
import { translateSessionExpired } from '../../../lib/channels.js';
import { ensureAgentSubscription } from '../../../controller/operations/ensureAgentSubscription.js';
import {
  encryptNodeFields,
  decryptNodeFields,
  getMemoryEncryptionInfo,
} from '../../../../core/lib/nodeCrypto.js';
import {
  formatUrn,
  agentSlugFromUrn,
} from '../../../../../shared/lib/urn.js';
import { compileTemplate } from '../../../../core/lib/includes/template.js';
import { chargeRequestServed } from '../../../../core/lib/includes/resolveNodeContent.js';
import { applyPlatformVariables } from '../../../lib/personaDescription.js';
import { noWorkerVariables } from '../../../lib/bootPrompt/variables.js';
import { recordServedPrompt, resolveServedBootPrompt, type ServedBootPrompt } from '../../../lib/bootPrompt/serve.js';
import {
  evaluateEdgeCondition,
  userMessageFor,
  type MemoryLayerHandle,
} from '../../../../core/lib/edge-conditions/index.js';
import { buildPrismaMemoryLayer } from '../../../../core/lib/edge-conditions/prisma-memory-layer.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { AgentNotFoundError, AmbiguousLegacyUrnError, AppNotFoundError, UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { appKeyMayActFor, appKeySessionMatchesAgent, canChatWithAgent, chatAuthorityAnchors, chatCarrierApps } from './agentChatAccess.js';
import { withAuthorizedMemoryTx, withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { activeAppInstallLicenseIdsForAgent } from '../../../lib/appAgent.js';
import { chatHomeAgentIfReachable, refuseUnreachableChatHomeAgent, resolveChatHomeAgent } from '../../../lib/chatHomeAgent.js';
import { canManageAgentSystemMemory } from '../../../lib/auth/managedSystemMemory.js';
import { participantAppWhere } from '../../../lib/auth/appParticipation.js';
import { GraphQLError } from 'graphql';
import { assertNoReservedJsonKey } from '../../../../../shared/lib/jsonKeyReserved.js';
import { agentHasNoSystemMemory } from '../../../lib/agentSystemMemory.js';
import { type InputJsonValue } from '../../../../../generated/prisma/runtime/library.js';
import { type Prisma } from '../../../../../generated/prisma/index.js';
import {
  validateChatScopeInvariants,
  findOrCreateAppClassMemory,
  locateAppClassMemory,
  chatScopeAccessFilter,
  sharedChatKnowledgeMemoryIds,
  ChatScopeError,
} from './chat-scope.js';
import { appKeyChatLocFilter, chatLocFilter, pickChatNode } from '../../../lib/chatLoc.js';
import { admitAppKeyChatTurn, appKeyMayTakeChatTurns, appKeyTenant, type SentByApp } from './appKeyChatTurn.js';
import { decideChatRouting, applyChatRoutingDecision, getGoalStack } from '../../../lib/chatRouting.js';
import { reportPartialTurn, routingRefusedReport } from '../../../lib/chatPartialTurn.js';
import { nodesUsed } from '../../../../core/lib/nodeUse.js';
import type { NodeRef } from '../../../../core/needs.js';
import {
  type Context,
  requireRole,
  requireMemoryWriteAccess,
  isMemoryWriteRefusal,
  memoryAccessFilter,
  loadReadableMemoryRecord,
  resolveMemoryRefConcealed,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { buildRespondToolSchema } from './resolvers.helpers.chat.js';
import { appendRouteEntry } from '../../../lib/chatRouting.js';
import { rethrowAiConfigTyped } from './resolvers.helpers.aiConfig.js';
import { normalizeChatAiConfigChoice } from '../../../../chatbot/lib/chatbotAiConfig.js';
import { escapePrismaLikePattern } from '../../../../core/lib/literalLocPrefix.js';
import { refuseQuestionFamily } from '../../../lib/questions/index.js';
import { assertBatchMutable } from '../../../../core/lib/bulkMutationGate.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { isNodeLocUniqueViolation } from '../../../../../shared/lib/prismaErrors.js';
import { unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { sessionScopedMemoryIds } from '../../../lib/auth/sessionScopedMemoryIds.js';
import {
  hasEntryCondition, pickEntryConversation, pickFallbackConversation, topLevelConversations,
} from '../../../lib/chatConversationOrder.js';
import {
  entryStartMessageFor, validateEntryCondition, type EntryStartReason,
} from '../../../../core/lib/edge-conditions/entryCondition.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import {
  chatHomeInvalid, chatScopeLabel, findAppUserChatHome, judgeChatHome, provisionAppUserChatHome,
  type ChatHomeDefault, type JudgedChatHome,
} from './chatHome.js';
import { refusedAppUserMemoryPrincipal } from './appUserMemoryEligibility.js';
import { loadChatScript, type ChatScript, type ScriptRule } from '../../../lib/chatScript.js';
import { conversationStageOrder } from '../../../lib/chatRouting/nextStage.js';

/**
 * How many of a chat's most recent messages `sendChatMessage` hands the model.
 *
 * Named rather than inline because it is a CEILING on the model's view of the
 * conversation, not a page size: past it the transcript is silently truncated,
 * and #1111 is what that costs when the truncation takes the wrong end. A
 * summary-aware assembly (feeding `saveChatSummary`'s output back in place of
 * the messages it covers) is the real answer and is deliberately not this.
 */
const MODEL_HISTORY_LIMIT = 50;

/**
 * #6383: the chat doors' write check on the chat's host memory. The shared gate refuses a soft-deleted memory to everyone
 * (hrn:node:hadronmemory.com:specs:cor:dmo:010:04), and such a refusal answers exactly as a chat that does not exist
 * (`chatNotFoundError`), never the bare FORBIDDEN. Every other refusal is the gate's own, unchanged: a caller the chat
 * filter admits (the chat's author or the memory's creator) keeps the write denial on a live memory
 * (hrn:node:hadronmemory.com:specs:cor:api:140:03, #3598). So that caller, if they can no longer read the memory, DOES see
 * the deletion: FORBIDDEN while it is live, CHAT_NOT_FOUND once it is soft-deleted; the two rules together decide it
 * (Wolfgang's ruling on #6768, Rodolfo F1). Nobody the filter does not admit learns anything.
 */
async function requireChatHostWrite(ctx: Context, memoryId: string): Promise<void> {
  try {
    await requireMemoryWriteAccess(ctx, memoryId);
  } catch (err) {
    if (isMemoryWriteRefusal(err) && await chatHostSoftDeleted(ctx, memoryId)) throw chatNotFoundError();
    throw err;
  }
}

/** #6383: whether the chat's host memory is soft-deleted (a missing row reads as not). */
async function chatHostSoftDeleted(ctx: Context, memoryId: string): Promise<boolean> {
  return !!(await ctx.db.memory.findUnique({ where: { id: memoryId }, select: { deletedAt: true } }))?.deletedAt;
}

/** A carrier App appeared after the anchors were chosen (#1585, Chip); retry with fresh anchors. */
class ChatAuthorityScopeChanged extends Error {}

/**
 * #1717 (Diego on #1725): the transaction every chat-by-loc write runs in. The
 * pre-transaction `requireMemoryWriteAccess` only fails fast; a membership
 * revoked while the write waited for its lock would still have been admitted.
 * So the gate runs again on the transaction, after the authority anchors a
 * revoker holds exclusively (the memory, its owners, the caller, and the App
 * an app-class memory belongs to) and before any chat lock or write.
 */
async function chatWriteTx(
  ctx: Context,
  memoryId: string,
  /** #7051: the chat of a turn taken with an App key; the transaction asks the key's admission again instead of the memory write check. */
  keyChat?: { id: string; memoryId: string },
): Promise<ChatTxRunner> {
  const memory = await ctx.db.memory.findUnique({ where: { id: memoryId }, select: { appId: true, isEncrypted: true } });
  const anchors = memory?.appId ? [{ kind: 'app' as const, id: memory.appId }] : [];
  return (fn) => withAuthorizedMemoryTx(
    ctx, memoryId, anchors,
    async (txCtx) => {
      // #6383: the door's own wrapper, on the transaction. #7051: for the key, its admission on the transaction.
      if (keyChat) await admitAppKeyChatTurn(txCtx, keyChat);
      else await requireChatHostWrite(txCtx, memoryId);
      const fresh = await txCtx.db.memory.findUnique({ where: { id: memoryId }, select: { isEncrypted: true } });
      if (!fresh || fresh.isEncrypted !== memory?.isEncrypted) throw new GraphQLError('Chat authority changed; retry with fresh context.', { extensions: { code: 'CHAT_AUTHORITY_SCOPE_CHANGED' } });
    },
    (tx) => fn(tx),
  ).catch(async (err: unknown) => {
    // #6383 (Jamir F1, Jane F1 on #6768): a host memory soft-deleted after the door's own check is refused by
    // withAuthorizedTx's anchor liveness check (authorizationDenied, "Forbidden") BEFORE the wrapper above runs. That
    // refusal answers as a missing chat too, as the wrapper does; every other failure is unchanged.
    if ((isAuthorizationDenial(err) || isMemoryWriteRefusal(err)) && await chatHostSoftDeleted(ctx, memoryId)) throw chatNotFoundError();
    throw err;
  });
}

/** #1418: what a server-owned turn passes so each write transaction commits only while the turn holds its claim. */
export type ChatTurnFence = (tx: Prisma.TransactionClient) => Promise<void>;

/**
 * #1418: every write transaction of a server-owned turn ENDS by proving the turn still holds its claim, so the proof
 * commits with the write or the write rolls back. Last, after the memory and node locks (the order the turn's own
 * finishing write and the encryption passes take them).
 */
function fencedChatTx(inTx: ChatTxRunner, fence?: ChatTurnFence): ChatTxRunner {
  if (!fence) return inTx;
  return (fn) => inTx(async (tx) => {
    const out = await fn(tx);
    await fence(tx);
    return out;
  });
}

/**
 * #2047 (S10) — what a chat is served: the compiled boot prompt (approved revision, as-is), its platform
 * variables bound to the Agent (a chat binds no worker). Resolved BEFORE the chat is created or answered, so a refusal
 * is the same typed refusal a bind gives and leaves no chat behind. The App is the one the chat's holding memory belongs
 * to; a chat held in a memory with no App serves the Agent's own pointer and has no App to record under.
 */
export async function serveChatPrompt(
  db: Context['db'],
  agent: { id: string; name: string; urn: string; personaRole: string | null },
  appId: string | null,
  llmModel: string | null,
  caller: Context,
): Promise<{ text: string; served: ServedBootPrompt; variables: Record<string, string> }> {
  // The caller receives this text in systemMessage, so App participation alone cannot grant org text; a key with no
  // person is judged on the owner's licence (#3653).
  const current = await db.agent.findUnique({ where: { id: agent.id }, select: { id: true, organizationId: true, ownerUserId: true, visibility: true, deletedAt: true } });
  if (!current || !(await canChatWithAgent(caller, current))) throw new AgentNotFoundError(agent.id);
  if (appId) {
    const app = await db.app.findUnique({ where: { id: appId }, select: { organizationId: true, ownerUserId: true } });
    if (app && !(await personalOrgAgentServeAllowed(db, app, agent.id, caller.userId))) {
      throw new AgentNotFoundError(agent.id);
    }
  }
  const served = await resolveServedBootPrompt(db, { surface: 'chat', appId, agent: { id: agent.id, name: agent.name } });
  const variables = noWorkerVariables(agent, llmModel);
  // #3096 / cor:dmo:150:08: provenance label is record metadata, never another prompt variable.
  return { text: applyPlatformVariables(served.content, variables), served, variables: {
    ...variables, 'session.llmModel.source': llmModel === null ? 'unspecified' : 'client-reported',
  } };
}

/**
 * #2047 (R37) — a chat records what it was served again only when the served revision or its filled variable values CHANGED (#3096). (chat, ordinal) is unique, so
 * two concurrent turns can race for one ordinal; the loser must not assume the winner recorded ITS revision (the two may
 * have resolved different revisions around an approval). It re-reads the latest record and retries at the next ordinal
 * until the latest record matches what this turn served, so a served revision or filled value set is never missing from the audit history.
 */
export async function recordChatServedIfChanged(
  db: Context['db'],
  chatId: string,
  agentId: string,
  appId: string | null,
  chatServed: { served: ServedBootPrompt; variables: Record<string, string> },
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const last = await db.servedPrompt.findFirst({ where: { chatId }, orderBy: { ordinal: 'desc' }, select: { compiledNodeId: true, servedRevSeq: true, ordinal: true, variables: true } });
    if (last && last.compiledNodeId === chatServed.served.compiledNodeId && last.servedRevSeq === chatServed.served.servedRevSeq && isDeepStrictEqual(last.variables, chatServed.variables)) return;
    try {
      await recordServedPrompt(db, { kind: 'CHAT', chatId, appId, agentId, ordinal: (last?.ordinal ?? 0) + 1 }, chatServed.served, chatServed.variables);
      return;
    } catch (err) {
      if ((err as { code?: string }).code !== 'P2002') throw err;
    }
  }
  throw new Error('chat served-prompt record kept conflicting');
}

/** #6531: the chat moved after its request was built; the write rolls back and the request is built again. */
class StaleChatRequest extends Error {
  constructor(readonly now: { conversationName: string; stageName: string }) { super('chat request is stale'); }
}

/** #5394: the shared start's participation refusal, one text for every App the caller cannot use, so it names none. */
const SHARED_CHAT_NOT_MEMBER_MESSAGE = 'Cannot create a shared chat — you are not a member of this App, or it does not install this Agent.';

/**
 * #5394 (hrn:node:hadronmemory.com:specs:cor:cht:010:02; Holger 2026-11-27, decisions:2026-11-27-holger-rulings-to-victor-
 * startchat-needs-app item 3): the App a start runs under is the one the call identifies, and nothing else. An App
 * credential carries it (`ctx.appId`); otherwise the caller names it (`appRef`, the CLI's global `--app`). No App is ever
 * searched for.
 *
 * Judged before the Agent is resolved or read, so it depends only on the request and the caller:
 * - neither the credential nor the request names an App, or `appRef` names another App than the credential's:
 *   CHAT_APP_NOT_IDENTIFIED;
 * - `appRef` (with no App credential) is resolved only among the Apps the caller takes part in (`participantAppWhere`,
 *   memberships included). Anything else (an App she is not in, one that does not exist, a malformed ref) is the start's
 *   own participation refusal, one answer for all of them, so it is no App-existence oracle (gate amendment, Xan #154443).
 * Install, licence and participation are then judged against this App alone, by the start itself.
 */
async function identifyChatApp(ctx: Context, appRef: string | null, chatScope: 'private' | 'shared', agentRef: string): Promise<string> {
  const notIdentified = () => new ChatScopeError('CHAT_APP_NOT_IDENTIFIED',
    'startChat needs to know which App supplies this chat: use an App credential, or name the App (appRef; the CLI\'s global --app).');
  if (appRef == null) {
    if (!ctx.appId) throw notIdentified();
    return ctx.appId;
  }
  const participation = ctx.appId ? null : await participantAppWhere(ctx.db, ctx, { includeMemberships: true });
  if (!ctx.appId && !participation) throw cannotUse();
  try {
    return (await resolveAppRef(ctx.db, appRef, { scope: ctx.appId ? { id: ctx.appId } : participation! })).id;
  } catch (err) {
    if (!(err instanceof AppNotFoundError || err instanceof UrnNotQualifiedError || err instanceof AmbiguousLegacyUrnError)) throw err;
    throw ctx.appId ? notIdentified() : cannotUse();
  }
  function cannotUse(): Error {
    return chatScope === 'shared'
      ? new ChatScopeError('SHARED_CHAT_REQUIRES_APP_CONTEXT', SHARED_CHAT_NOT_MEMBER_MESSAGE)
      : new AgentNotFoundError(agentRef);
  }
}

export const chatMutations = {
    startChat: async (
      _: unknown,
      {
        agentRef,
        userId,
        conversationName,
        scope,
        memoryRef,
        isTestRun,
        llmModel,
        aiConfigChoice,
        appRef,
      }: {
        agentRef: string;
        userId?: string;
        conversationName?: string;
        // Spec 017: chosen at chat creation, immutable afterward.
        scope?: 'private' | 'shared' | null;
        // #5027 (cor:acl:030:01): the memory the chat is saved in.
        memoryRef?: string | null;
        // Spec 019: skip cross-cutting side-effects when the call comes
        // from the Tester. Defaults to false; see typeDefs for the
        // full rationale.
        isTestRun?: boolean;
        llmModel?: string | null;
        // #3957 (cor:dmo:050:10): the chat's AI config choice, stored with it.
        aiConfigChoice?: string | null;
        // #5394: the App that supplies the chatbot and keeps the chat, when the credential does not carry one.
        appRef?: string | null;
      },
      ctx: Context,
    ) => {
      // #1581 review (Atilla, Copilot): a pure App key carries no platform
      // roles. It is authorized by canChatWithAgent's App-install rule below,
      // not by a role, so the role check applies to user principals only.
      const pureAppKey = Boolean(ctx.appId && !ctx.userId);
      if (!pureAppKey) requireRole(ctx, 'READER');
      // Validate before provisioning memory, nodes or a subscription. This input grants nothing.
      const reportedModel = clientReportedChatModel(llmModel);

      // Spec 017 / #5027: the label is decided below, once the Agent's default home is known. With neither memoryRef,
      // scope nor a default it is today's `private`.
      let chatScope: 'private' | 'shared' = scope ?? 'private';

      // #5394 (hrn:node:hadronmemory.com:specs:cor:cht:010:02): the App that supplies the chatbot and keeps the chat is the
      // one the call identifies, never one found by searching; judged before the Agent is resolved or read.
      const chatAppId = await identifyChatApp(ctx, appRef ?? null, chatScope, agentRef);

      // 007-entity-id-or-urn: agentRef may be ID, bare URN, or prefixed URN.
      // #4142 (S6): userId stays a raw PK — a compare-and-set against the
      // session's user, not an entity the caller names.
      const { id: resolvedAgentId } = await resolveAgentRef(ctx.db, agentRef);

      // #1581: the caller must be able to reach this Agent BEFORE anything is
      // read from it (its system prompt is returned below) or provisioned for
      // it. Refused exactly like an unknown Agent, so it discloses nothing.
      const gateRow = await ctx.db.agent.findUnique({
        where: { id: resolvedAgentId },
        select: { id: true, organizationId: true, ownerUserId: true, visibility: true, deletedAt: true },
      });
      if (!gateRow || !(await canChatWithAgent(ctx, gateRow))) {
        // #1148: an owner already knows their own retained install. Give its licence refusal,
        // without widening the Agent read gate or exposing another person's installation.
        if (gateRow && ctx.userId && !ctx.impersonation && !isRunPrincipal(ctx)) {
          const knownInstall = await ctx.db.app.findFirst({where:{
            ownerUserId:ctx.userId,organizationId:null,deletedAt:null,uninstalledAt:null,
            id:chatAppId,appAgents:{some:{agentId:resolvedAgentId}},
          },select:{id:true,organizationId:true,ownerUserId:true}});
          if(knownInstall && !(await personalOrgAgentLicenseHolds(ctx.db,knownInstall,resolvedAgentId))) {
            throw bootPromptRefusal('BOOT_PROMPT_INSTALL_LICENSE_INACTIVE', { surface: 'chat', agentName: '' });
          }
        }
        throw new AgentNotFoundError(agentRef);
      }
      // A session-bound App key chats only with its session's Agent: the chat
      // is hosted in the session's memory (Ada #6070).
      if (pureAppKey && !(await appKeySessionMatchesAgent(ctx, resolvedAgentId))) {
        throw new AgentNotFoundError(agentRef);
      }

      // Resolve effective user id. The portal calls with userId omitted and
      // we use ctx.userId. The App Key path can pass an externalUserId.
      // Legacy callers with no user get "anonymous".
      //
      // #1581: only a pure App key acts on behalf of another user. A signed-in
      // user acts as themselves; naming someone else is refused rather than
      // provisioning a license onto that person's account.
      // The acting user. A session-bound App key ALWAYS acts as its session's
      // user (Chip, #1583 QA): omitting `userId` must not skip the check below
      // and write an "anonymous" chat into that user's session memory. A
      // supplied `userId` must equal the session's user.
      let actingUserId: string | undefined = userId ?? undefined;
      if (pureAppKey && ctx.sessionId) {
        const session = await ctx.db.session.findUnique({
          where: { id: ctx.sessionId },
          select: { userId: true },
        });
        if (session?.userId) {
          if (userId != null && userId !== session.userId) throw new UserNotFoundError(userId);
          actingUserId = session.userId;
        }
      }
      if (actingUserId != null && actingUserId !== ctx.userId) {
        if (!pureAppKey) {
          throw authorizationDenied('Forbidden: only an App key can start a chat on behalf of another user.');
        }
        // Ada's ruling (#6055, tightened #6070): an App key acts only for a
        // live AppMember of THAT App, and a session-bound key only for its
        // session's own user. Anything else reads as an unknown user.
        if (!(await appKeyMayActFor(ctx, actingUserId))) {
          throw new UserNotFoundError(actingUserId);
        }
      }
      const effectiveUserId = actingUserId ?? ctx.userId ?? 'anonymous';

      // Load agent with system memory
      const agent = await ctx.db.agent.findUniqueOrThrow({
        where: { id: resolvedAgentId },
        include: { memoryItems: { include: { memory: true } } },
      });

      const systemMemoryId = (agent as any).systemMemoryId as string | null;
      if (!systemMemoryId) throw agentHasNoSystemMemory(agent.id); // #5142: typed, past the gates, before any write

      // #5027 (cor:acl:030:01, D-2026-11-26-008): which home decides. memoryRef first; else an explicit scope (today's
      // paths); else the Agent's default; else today's `private`. A null default is byte-identical to today.
      const agentDefaultHome = (agent as { defaultChatHome?: ChatHomeDefault | null }).defaultChatHome ?? null;
      let classDefault: 'personal' | 'private' | null = null;
      if (memoryRef == null && scope == null && agentDefaultHome) {
        if (agentDefaultHome === 'APP_SHARED') chatScope = 'shared';
        else classDefault = agentDefaultHome === 'PERSONAL' ? 'personal' : 'private';
      }

      // ── Target memory selection ──────────────────────────────────────
      // The chat (and its future messages + extracted data) get stored
      // in a user-scoped memory. Four auth paths:
      //   0. (Spec 017) `scope: 'shared'` → app-class memory of the identified App (#5394), which must install the
      //      Agent; a signed-in caller must be its AppMember, a pure App key starts it for the user it may act for.
      //   1. App Key session with an active sessionId → use session.memoryId
      //   2. JWT user → find-or-create a per-user memory of the identified App for (agent, ctx.userId)
      //   3. Anything else (a userless principal outside a session) → no home (#5394 removed the legacy fallback)
      /** #4046: eligible cold homes follow live participation, within the stamped start-route limits. */
      const coldAppWhere = async (client: Context['db'], principal: Context): Promise<Prisma.AppWhereInput | null> => {
        if (!principal.userId) return null;
        const participation = await participantAppWhere(client, principal, { includeMemberships: true });
        return participation ? { AND: [
          participation,
          appInstallationWhere(resolvedAgentId),
          { OR: [{ ownerUserId: null }, { ownerUser: { deletedAt: null } }] },
          // Owner-only user Apps remain outside this start route (Vera #102893).
          { OR: [{ organizationId: { not: null } }, { members: { some: { userId: principal.userId } } }] },
        ] } : null;
      };
      // `named`: a home judged by #5027's gate (memoryRef, or an Agent default's existing memory); re-judged in the
      // admission transaction, and its encryption answered before any write.
      // #6474: a reclaimed tombstone of the person's chat home takes the pending rows aimed at its nodes; the source
      // memories are reconciled once the chat's transaction is over (a rolled-back attempt reconciles harmlessly).
      const pendingEdgeRepairs = new PendingEdgeCountRepairs();
      type StartTarget = { appId: string | null; targetMemoryId: string | null; sharedAppId: string | null; ensureTarget: ((client: Context['db']) => Promise<string>) | null; named?: boolean };
      const namedTarget = (home: JudgedChatHome): StartTarget => ({
        appId: home.appId, targetMemoryId: home.id, sharedAppId: chatScopeLabel(home.class) === 'shared' ? home.appId : null,
        ensureTarget: null, named: true,
      });
      const selectStartTarget = async (): Promise<StartTarget> => {
      if (memoryRef != null) {
        // #5027 Ask 2 and 4: resolve, then the home gate. A scope that contradicts the home's label is judged only after
        // the gate, so it never discloses the class of a memory the caller cannot use.
        const memoryId = await resolveMemoryRefConcealed(ctx, memoryRef, chatHomeInvalid);
        const home = await judgeChatHome(ctx, memoryId, resolvedAgentId);
        // #5394 x #5027: the chat runs under the identified App, so its home is a memory of that App. Another App's
        // memory is the same one refusal as every other unusable home, judged after the gate (it names nothing).
        if (home.appId !== chatAppId) throw chatHomeInvalid();
        const label = chatScopeLabel(home.class);
        if (scope != null && scope !== label) {
          throw new GraphQLError('scope contradicts the class of the named memory; omit it.', { extensions: { code: 'BAD_USER_INPUT' } });
        }
        chatScope = label;
        return namedTarget(home);
      }
      if (classDefault) {
        // #5027 Ask 3: the caller's own memory of the default's class in this App. #5394: the App is the identified one
        // (the App key's own, or the signed-in caller's appRef), never searched for; a signed-in caller must take part in
        // it and be servable under its licence by the same rule today's per-user home uses.
        chatScope = 'private';
        const ownerId = effectiveUserId !== 'anonymous' ? effectiveUserId : null;
        let homeAppId: string | null = null;
        if (ctx.appId) {
          homeAppId = (await activeAppInstallLicenseIdsForAgent(ctx.db, resolvedAgentId, [chatAppId])).has(chatAppId) ? chatAppId : null;
        } else if (ctx.userId) {
          const candidateWhere = await coldAppWhere(ctx.db, ctx);
          const app = candidateWhere ? await ctx.db.app.findFirst({
            where: { AND: [candidateWhere, { id: chatAppId }] }, select: { id: true, organizationId: true, ownerUserId: true },
          }) : null;
          if (app
            && (await activeAppInstallLicenseIdsForAgent(ctx.db, resolvedAgentId, [app.id])).has(app.id)
            && await personalOrgAgentServeAllowed(ctx.db, app, resolvedAgentId, ctx.userId)) homeAppId = app.id;
        }
        if (!homeAppId || !ownerId) throw chatHomeInvalid();
        const existing = await findAppUserChatHome(ctx.db, homeAppId, ownerId, classDefault);
        if (existing) {
          const home = await judgeChatHome(ctx, existing, resolvedAgentId);
          if (home.appId !== chatAppId) throw chatHomeInvalid();
          return namedTarget(home);
        }
        // Only the signed-in person acting as themselves creates it (cor:dmo:060:20, person only); a user-owned App's
        // personal/private memories are not built yet (#5186).
        if (refusedAppUserMemoryPrincipal(ctx) || ownerId !== ctx.userId) throw chatHomeInvalid();
        const homeApp = await ctx.db.app.findUnique({ where: { id: homeAppId }, select: { organizationId: true } });
        if (!homeApp?.organizationId) throw chatHomeInvalid();
        const klass = classDefault;
        return {
          appId: homeAppId, targetMemoryId: null, sharedAppId: null,
          ensureTarget: (client) => provisionAppUserChatHome(client as unknown as Prisma.TransactionClient, {
            appId: homeAppId!, userId: ownerId, agentId: resolvedAgentId, klass, repairs: pendingEdgeRepairs,
          }),
        };
      }
      let targetMemoryId: string | null = null;
      let prospectiveAppId: string | null = null;
      let sharedAppId: string | null = null;
      let ensureTarget: ((client: Context['db']) => Promise<string>) | null = null;
      if (chatScope === 'shared') {
        // Spec 017 FR-006, #5394: a shared chat runs under the identified App (an App credential included, which retired
        // SHARED_CHAT_NOT_AVAILABLE_FOR_APP_SESSIONS), which must install the Agent with a live licence, and is started by
        // a person. A signed-in user must be an AppMember of that App. A pure App key starts it for the user it acts for,
        // already admitted above by appKeyMayActFor (a live AppMember of this App, or a user it minted), so its own App
        // is the authority there. No other App is searched for.
        const sharedStarter = ctx.userId ?? actingUserId ?? null;
        if (!sharedStarter) {
          throw new ChatScopeError(
            'SHARED_CHAT_REQUIRES_APP_CONTEXT',
            'Cannot create a shared chat without a person: sign in, or start it for a user of this App.',
          );
        }
        const sharedAppSelect = { id: true, urn: true, name: true, organizationId: true, ownerUserId: true } as const;
        const installedHere = { id: chatAppId, ...appInstallationWhere(resolvedAgentId), deletedAt: null };
        const candidate = ctx.userId
          ? (await ctx.db.appMember.findFirst({
            where: { userId: ctx.userId, appId: chatAppId, app: installedHere },
            select: { app: { select: sharedAppSelect } },
          }))?.app ?? null
          : await ctx.db.app.findFirst({ where: installedHere, select: sharedAppSelect });
        if (!candidate) {
          throw new ChatScopeError('SHARED_CHAT_REQUIRES_APP_CONTEXT', SHARED_CHAT_NOT_MEMBER_MESSAGE);
        }
        const licensedAppIds = await activeAppInstallLicenseIdsForAgent(ctx.db, resolvedAgentId, [candidate.id]);
        if (!licensedAppIds.has(candidate.id)) {
          throw new ChatScopeError(
            'SHARED_CHAT_REQUIRES_APP_CONTEXT',
            'Cannot create a shared chat — the Agent is no longer active in this App.',
          );
        }
        const selectedApp = candidate;
        sharedAppId = selectedApp.id;
        // Idempotent: first shared chat under the (App, Agent) pair
        // provisions the app-class memory; subsequent calls reuse it.
        // Keyed per-agent (not per-app) so multi-Agent Apps — the model
        // the 2026-05-12-user-installing-app session settled on — get
        // one shared memory per installed Agent.
        // #4039 (D8): found with no write (no create, no revive, no adopt); provisioned only once the start is decided.
        targetMemoryId = await locateAppClassMemory({
          appId: selectedApp.id, agentId: resolvedAgentId, agentUrn: agent.urn, organizationId: selectedApp.organizationId, db: ctx.db,
        });
        const sharedApp = selectedApp;
        ensureTarget = async (client) => {
          const liveApp = await client.app.findUniqueOrThrow({ where: { id: sharedApp.id }, select: { id: true, urn: true, name: true, organizationId: true, ownerUserId: true } });
          return findOrCreateAppClassMemory({
            appId: sharedApp.id,
            appUrn: liveApp.urn,
            appName: liveApp.name,
            agentId: resolvedAgentId,
            agentUrn: agent.urn,
            agentName: agent.name,
            organizationId: liveApp.organizationId,
            ownerUserId: liveApp.ownerUserId,
            actingUserId: sharedStarter,
            db: client,
            inTransaction: true,
          });
        };
      } else if (ctx.appId && ctx.sessionId && !ctx.userId) {
        // #934: PURE App-key shape only — user principals can now carry a
        // session binding too (heartbeat attribution), and a hybrid
        // user+selection principal entering this branch would write the chat
        // to the bound session's memoryId (often null for a coding session —
        // a hard failure) instead of taking the user-memory path below. Same
        // guard as the getAccessibleMemoryIds session branch (PR #983 review,
        // Codex/Copilot P1).
        const session = await ctx.db.session.findUnique({
          where: { id: ctx.sessionId },
          select: { memoryId: true },
        });
        // #1376: the bound session's memory is a target only inside the session's verified reach
        // (an item-linked org memory in Session.memoryId is not; Diego P1). The same set the read paths use,
        // so a user's personal/private session memory (read-only in the access map) stays a chat target.
        targetMemoryId = session?.memoryId &&
          (await sessionScopedMemoryIds(ctx.db, ctx.appId, ctx.sessionId, ctx)).includes(session.memoryId)
          ? session.memoryId : null;
        // #2895 (Vera, option a): an Agent's system memory is the Agent's own definition, not a chat space. The read
        // scope above keeps it (reads are unchanged), but no API path writes it into Session.memoryId, so a chat
        // never lands in it. Refused through the same null as any unreadable target, so nothing is disclosed.
        // (#3301 moved this check below the branch chain so every branch shares it.)
      } else if (ctx.userId) {
        // #5380 (cor:cht:010:02): createMemoryInApp stamps the Agent on a person's private memory too (#5183), and a
        // private memory is never a chat home (validateChatScopeInvariants refuses it at the first send), so the lookup
        // never selects one: with no other row it takes the no-home path below. Personal first, then any other stamped
        // row (a corrupt system row is still found and refused below, #3301); oldest, then id, within each, so the pick
        // never depends on row order.
        // #5394: only a home of the identified App is reused. Another App's home, and the no-App knowledge home the
        // retired manager route wrote (app_id null), are never picked.
        const userHomeWhere = { userMemoryOfAgentId: resolvedAgentId, createdBy: ctx.userId, appId: chatAppId, deletedAt: null };
        const userHomeOrder = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
        const existing =
          await ctx.db.memory.findFirst({ where: { ...userHomeWhere, class: 'personal' }, select: { id: true }, orderBy: userHomeOrder }) ??
          await ctx.db.memory.findFirst({ where: { ...userHomeWhere, class: { not: 'private' } }, select: { id: true }, orderBy: userHomeOrder });
        if (existing) {
          targetMemoryId = existing.id;
        } else {
          // Resolve the prospective home before any definition read or provisioning (#4046), against the identified App
          // only (#5394): the caller must take part in it (#4046 gate amendment: AppMember, or org CONTRIBUTOR+, through
          // the shared participation predicate; owner-only user Apps remain outside this start path, Vera #102893), and it
          // must install the Agent with a live licence the caller may be served under. Otherwise the start is refused
          // like an unknown Agent, as a caller with no such App always was; no other App is tried, and no App-less
          // knowledge home is provisioned (the Agent manager's direct route is retired).
          const candidateWhere = await coldAppWhere(ctx.db, ctx);
          const app = candidateWhere ? await ctx.db.app.findFirst({
            where: { AND: [candidateWhere, { id: chatAppId }] },
            select: { id: true, organizationId: true, ownerUserId: true },
          }) : null;
          const usable = app
            && (await activeAppInstallLicenseIdsForAgent(ctx.db, resolvedAgentId, [app.id])).has(app.id)
            && await personalOrgAgentServeAllowed(ctx.db, app, resolvedAgentId, ctx.userId);
          if (!app || !usable) throw new AgentNotFoundError(agentRef);
          prospectiveAppId = app.id;
          const homeUserId = ctx.userId;
          // #4039/#4046: writes remain deferred until admission and entry selection pass.
          ensureTarget = async (client) => {
            if (!agent.organizationId) {
              throw new GraphQLError('Lazy per-user memory provisioning is not supported for a user-owned Agent yet.', { extensions: { code: 'BAD_USER_INPUT' } });
            }
            const org = await client.organization.findUniqueOrThrow({
              where: { id: agent.organizationId }, select: { urn: true },
            });
            const opaqueId = generateId();
            const agentSlug = agentSlugFromUrn(agent.urn);
            // #697 Stage 3: flat single-atom v2 urn (`<org>:<opaqueId>`). The
            // per-user `app-user` scope lives in the row columns (class/userId/
            // userMemoryOfAgentId/appId), not the URN path. Fresh opaque id ⇒ no
            // collision, stored unaliased.
            const memoryUrn = await mintMemoryUrnV2(client, {
              root: org.urn,
              desiredSlug: opaqueId,
              authorRoot: agentSlug,
            });

            const created = await client.memory.create({
              data: {
                organizationId: agent.organizationId,
                urn: memoryUrn,
                name: `${agent.name} — ${homeUserId}`,
                // 005-agent-subscription: personal-class memory; userId owner-pivot is required by the bidirectional
                // CHECK constraint (class IN (personal,private) ⇔ userId NOT NULL). 035-visibility-enum-cleanup: a
                // personal memory has NULL visibility (class-driven privacy).
                userId: homeUserId,
                class: 'personal',
                visibility: null,
                userMemoryOfAgentId: resolvedAgentId,
                appId: app.id,
                createdBy: homeUserId,
              },
            });
            return created.id;
          };
        }
      } else {
        // #5394: a userless principal outside a session has no chat home. (The legacy "first writable attached memory"
        // fallback only ever answered null here since #3354, and with an App always identified it is gone.)
        targetMemoryId = null;
      }
      const homeAppId = targetMemoryId
        ? (await ctx.db.memory.findUnique({ where: { id: targetMemoryId }, select: { appId: true } }))?.appId ?? null
        : null;
      // A shared start belongs to the selected App, even if its located row moves concurrently.
      const appId = sharedAppId ?? homeAppId ?? prospectiveAppId;
      return { appId, targetMemoryId, sharedAppId, ensureTarget };
      };
      // #4046 (cor:acl:010:01): a start's definition reads belong to its selected
      // home's App, even before that home is provisioned. Managers have no App
      // exemption; their direct route is available only when the home has no App.
      const target = await selectStartTarget();
      // #3301: an Agent's own system row is never a home, even on a corrupt/session fixture.
      // Keep its existing no-target answer before any definition read or route-specific refusal.
      if (target.targetMemoryId && await ctx.db.agent.findFirst({ where: { systemMemoryId: target.targetMemoryId }, select: { id: true } })) {
        target.targetMemoryId = null;
      }
      if (!target.targetMemoryId && !target.ensureTarget) throw new Error('No target memory available for this chat');
      if (target.appId) {
        if (!await chatHomeAgentIfReachable(ctx.db, { appId: target.appId }, agent)) {
          throw new AgentNotFoundError(agentRef);
        }
      } else if (!await canManageAgentSystemMemory(ctx.db, ctx, systemMemoryId)) {
        throw new AgentNotFoundError(agentRef);
      }

      // #664/#752: the chat node and its messages parent live under the `chats`
      // subtree — a concurrent non-recursive delete of `chats` (or the chat)
      // could count zero descendants and orphan them. Create both under the
      // ancestor-path lock in one READ COMMITTED tx (advisory before row).
      // #1061 — the ids are minted inside the transaction; collected here so
      // the writes are recorded only after it commits.
      const startedNodes: { id: string; loc: string; memoryId: string }[] = [];
      // #1573: the gate and the license write commit together under every
      // authority anchor the gate can admit through (chatAuthorityAnchors),
      // the keys revokeAgentSubscription / removeAppMember / deleteApp /
      // uninstall / org-role changes hold exclusively. The gate re-runs on the
      // transaction after the anchor wait.
      // Chip (#1585 QA): the anchors are chosen BEFORE the transaction, so an
      // App that became a carrier in between (newly licensed, say) could admit
      // the caller unanchored. After the gate re-runs inside the transaction,
      // every carrier App (and its owner) must already be anchored; if not, the
      // attempt aborts before any write and retries with fresh anchors.
      let startedResult: { chatId: string; systemMessage: string; tools: Awaited<ReturnType<typeof buildRespondToolSchema>>; conversationName: string; stageName: string } | null = null;
      for (let attempt = 0; attempt < 3 && !startedResult; attempt++) {
        const chatAnchors = [...await chatAuthorityAnchors(
          ctx, gateRow, effectiveUserId !== 'anonymous' ? effectiveUserId : null,
        )];
        if (target.targetMemoryId) chatAnchors.push({ kind: 'memory', id: target.targetMemoryId });
        // The selected home is authority even when the caller is also an Agent manager.
        if (target.appId) {
          const app = await ctx.db.app.findUnique({ where: { id: target.appId }, select: { organizationId: true, ownerUserId: true } });
          chatAnchors.push({ kind: 'app', id: target.appId });
          if (app?.organizationId) chatAnchors.push({ kind: 'org', id: app.organizationId });
          if (app?.ownerUserId) chatAnchors.push({ kind: 'user', id: app.ownerUserId });
        }
        const anchored = new Set(chatAnchors.map((a) => `${a.kind}:${a.id}`));
        try {
          startedResult = await withAuthorizedTx(ctx, chatAnchors, async (txCtx) => {
            const current = await txCtx.db.agent.findUnique({
              where: { id: resolvedAgentId },
              select: { id: true, organizationId: true, ownerUserId: true, visibility: true, deletedAt: true },
            });
            // Chip (#1585 QA): read the carrier Apps ONCE. Prove each is
            // anchored, then admit only from that same set. Two separate
            // reads let a carrier admit the gate, be deleted unanchored, and
            // vanish from the second read.
            const carriers = await chatCarrierApps(txCtx, resolvedAgentId);
            for (const app of carriers) {
              const needed = [
                `app:${app.id}`,
                ...(app.organizationId ? [`org:${app.organizationId}`] : []),
                ...(app.ownerUserId ? [`user:${app.ownerUserId}`] : []),
              ];
              if (needed.some((key) => !anchored.has(key))) throw new ChatAuthorityScopeChanged();
            }
            if (
              !current ||
              current.organizationId !== gateRow.organizationId ||
              current.ownerUserId !== gateRow.ownerUserId ||
              !(await canChatWithAgent(txCtx, current, { carriers }))
            ) {
              throw new AgentNotFoundError(agentRef);
            }
            // A home transfer or App-owner change must not admit from an unanchored snapshot.
            if (target.targetMemoryId) {
              const home = await txCtx.db.memory.findUnique({ where: { id: target.targetMemoryId }, select: { appId: true } });
              if (!home || home.appId !== target.appId) throw new AgentNotFoundError(agentRef);
            }
            // #5027: a judged home is judged again after the anchor wait, by the same gate and with the same refusal.
            if (target.named && target.targetMemoryId) {
              const home = await judgeChatHome(txCtx, target.targetMemoryId, resolvedAgentId);
              if (chatScopeLabel(home.class) !== chatScope) throw chatHomeInvalid();
            }
            if (target.appId) {
              const app = await txCtx.db.app.findUnique({ where: { id: target.appId }, select: { organizationId: true, ownerUserId: true } });
              const needed = [`app:${target.appId}`, ...(app?.organizationId ? [`org:${app.organizationId}`] : []), ...(app?.ownerUserId ? [`user:${app.ownerUserId}`] : [])];
              if (needed.some(key => !anchored.has(key))) throw new ChatAuthorityScopeChanged();
            }
            // Selecting a new App home is also a grant: PUBLIC reach cannot
            // preserve stale App participation after an anchor wait.
            // #5027 (BLIND F1 on #5391, Xan's gate answer #154355): a judged home also requires the caller's AppMember
            // row in the home's App, judged here after the anchor wait, so a group MemoryMember who is not in the App
            // cannot start a chat there. Proposed for Holger: selecting an App home is also a grant. One home refusal.
            if (target.named && target.appId && txCtx.userId) {
              const member = await txCtx.db.appMember.findUnique({ where: { appId_userId: { appId: target.appId, userId: txCtx.userId } } });
              if (!member) throw chatHomeInvalid();
            } else if (target.sharedAppId && txCtx.userId) {
              const member = await txCtx.db.appMember.findUnique({ where: { appId_userId: { appId: target.sharedAppId, userId: txCtx.userId } } });
              if (!member) throw new AgentNotFoundError(agentRef);
            } else if (target.ensureTarget && target.appId && txCtx.userId) {
              const participation = await coldAppWhere(txCtx.db, txCtx);
              if (!participation || !await txCtx.db.app.findFirst({ where: { AND: [participation, { id: target.appId }] }, select: { id: true } })) {
                throw new AgentNotFoundError(agentRef);
              }
            }
            // Re-judge the start route after waiting for authority anchors (#4046).
            if (target.appId
              ? !await chatHomeAgentIfReachable(txCtx.db, { appId: target.appId }, current)
              : !await canManageAgentSystemMemory(txCtx.db, txCtx, systemMemoryId)) {
              throw new AgentNotFoundError(agentRef);
            }
            if (pureAppKey && !(await appKeySessionMatchesAgent(txCtx, resolvedAgentId))) {
              throw new AgentNotFoundError(agentRef);
            }
            if (actingUserId != null && actingUserId !== ctx.userId && !(await appKeyMayActFor(txCtx, actingUserId))) {
              throw new UserNotFoundError(actingUserId);
            }
          }, async (tx, txCtx) => {
            const agent = await txCtx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId }, include: { memoryItems: { include: { memory: true } } } });
            if (agent.systemMemoryId !== systemMemoryId) throw new AgentNotFoundError(agentRef);
            // #3957/#3960: validate the prospective App choice before reads or provisioning.
            const chatAppId = target.appId;
            const startAiConfigChoice = aiConfigChoice == null
              ? null
              : await normalizeChatAiConfigChoice(txCtx.db, chatAppId, aiConfigChoice).catch(rethrowAiConfigTyped);
            // Every definition read, provisioning write and chat write is now behind the locked admission.
            // If the agent has a published revision, the whole script (conversation structure, rules, extraction
            // spec) is read from that snapshot (pin-to-version, #4034); otherwise from the live nodes.
            const publishedLoc = (agent as any).publishedRevisionLoc as string | null;
            const script = await loadChatScript(txCtx.db, systemMemoryId, publishedLoc);
            const findSystemNode = (loc: string) => script.node(loc);
            const findSystemNodesByPrefix = (prefix: string) => script.nodesByPrefix(prefix);

            // #4039 (cor:cht:020:02 steps 3-6, B1-B3): does this conversation's entry condition hold for THIS starter?
            // Facts are the starter's own, from layer A (the pinned script's agent-wide defaults) and layer B (the located home
            // memory through the per-person view, #910). Nothing here writes. Any refusal is `ENTRY_CONDITION_FAILED`, judged before
            // the chat, memory, counter or subscription exists; the detail never carries a fact value or a memory identifier.
            const entryFailed = (reason: EntryStartReason, detail: { conversation?: string; field?: string; operator?: string } = {}) => {
              const msg = entryStartMessageFor(reason);
              console.error('[chat-start] entry condition failed', { agentId: resolvedAgentId, reason, detail });
              return new GraphQLError(msg.text, {
                extensions: {
                  code: 'ENTRY_CONDITION_FAILED', reason, messageId: msg.id,
                  detail: {
                    ...(detail.conversation !== undefined ? { conversation: detail.conversation } : {}),
                    ...(detail.field !== undefined ? { field: detail.field } : {}),
                    ...(detail.operator !== undefined ? { operator: detail.operator } : {}),
                  },
                },
              });
            };
            const entryHolds = (locatedMemoryId: string | null) => {
              let ready: Promise<{ homeMemoryId: string | null; agentBag: Record<string, unknown> }> | null = null;
              // Once per start: the located memory must be live and readable by the starter, and a key must be cached when it is encrypted.
              const prepare = () => ready ??= (async () => {
                let homeMemoryId = locatedMemoryId;
                // #3301: an Agent's system memory is never a chat's home, so it holds no facts.
                if (homeMemoryId && await txCtx.db.agent.findFirst({ where: { systemMemoryId: homeMemoryId }, select: { id: true } })) homeMemoryId = null;
                if (homeMemoryId) {
                  // The shared read gate decrypts an encrypted memory's record, so with no cached key it throws SESSION_EXPIRED:
                  // that is B1's refusal (the home memory is the starter's own), never a bare internal error.
                  const readable = await loadReadableMemoryRecord(txCtx, homeMemoryId).catch((e: unknown) => {
                    if (e instanceof Error && e.message.startsWith('SESSION_EXPIRED')) throw entryFailed('MEMORY_ENCRYPTED_NO_KEY');
                    throw e;
                  });
                  if (!readable) throw entryFailed('MEMORY_UNREADABLE');
                  const row = await txCtx.db.memory.findUnique({ where: { id: homeMemoryId }, select: { isEncrypted: true } });
                  if (row?.isEncrypted && !sessionKeyCache.getByMemoryId(homeMemoryId)) throw entryFailed('MEMORY_ENCRYPTED_NO_KEY');
                }
                return { homeMemoryId, agentBag: { config: await script.agentConfig() } as Record<string, unknown> };
              })();
              const holds = async (conv: { loc: string; data?: unknown }): Promise<boolean> => {
                const { homeMemoryId, agentBag } = await prepare();
                const conversation = conv.loc.split(':')[1];
                const condition = (conv.data as Record<string, unknown> | null | undefined)?.entryCondition;
                // B4: re-validate what a writer outside the save check may have stored, so a `chat.*` condition can never evaluate.
                const valid = validateEntryCondition(condition);
                if (!valid.ok) throw entryFailed(valid.error.code, { conversation, ...valid.error.detail });
                const personId = txCtx.userId ?? null; // the same person the turn's conditions read (#910)
                const layers: MemoryLayerHandle[] = [await script.conditionLayerA('entry-memory', conv.loc, personId)];
                if (homeMemoryId && (homeMemoryId !== systemMemoryId || script.pinned)) {
                  layers.push(await buildPrismaMemoryLayer(txCtx.db, 'user-memory', homeMemoryId, conv.loc, personId));
                }
                const result = await evaluateEdgeCondition({
                  condition,
                  edge: { id: conv.loc, sourceNodeUrn: conv.loc },
                  memoryLayers: layers,
                  agent: agentBag,
                });
                if (!result.ok) {
                  throw entryFailed(result.error.code, { conversation, field: result.error.detail.field, operator: result.error.detail.operator });
                }
                return result.fired;
              };
              return { prepare, holds };
            };

            // #5027 Ask 4: an encrypted judged home is allowed; with no cached key the start answers B1's refusal, after
            // the home gate (so it tells only a caller who may use the memory) and before anything is written.
            if (target.named && target.targetMemoryId) {
              const enc = await txCtx.db.memory.findUnique({ where: { id: target.targetMemoryId }, select: { isEncrypted: true } });
              if (enc?.isEncrypted && !sessionKeyCache.getByMemoryId(target.targetMemoryId)) throw entryFailed('MEMORY_ENCRYPTED_NO_KEY');
            }

            // ── Conversation selection ───────────────────────────────────────
            let convName: string;
            if (conversationName) {
              convName = conversationName;
            } else {
              // #6196 (cor:cht:020:02): every top-level conversation is eligible, ordered by URN, on live or snapshot scripts.
              const startNodes = await findSystemNodesByPrefix('conversations:');
              const entry = entryHolds(target.targetMemoryId);
              if (topLevelConversations(startNodes).some(hasEntryCondition)) {
                // D8: locate the home memory (a read, nothing written), evaluate, and provision only after the start is decided.
                // B1: eager. Whether the home memory is usable is decided before any condition is read, so an encrypted
                // memory with no key refuses even when the first conversation in order has no condition (cor:cht:020:02 edge case).
                await entry.prepare();
              }
              const chosen = await pickEntryConversation(startNodes, entry.holds);
              if (!chosen) {
                throw new ChatScopeError('AGENT_HAS_NO_CONVERSATIONS', 'Agent has no conversations configured.');
              }
              convName = chosen.loc.split(':')[1];
            }

            const convNode = await findSystemNode(`conversations:${convName}`);
            if (!convNode) {
              throw new ChatScopeError(
                'CONVERSATION_NOT_FOUND',
                "Conversation not found in agent's system memory.", // #5168: the name is not quoted back
              );
            }

            const convData = (convNode.data as Record<string, unknown>) ?? {};
            const stageOrder = (convData.stageOrder as string[]) ?? [];
            const firstStage = stageOrder[0];
            if (!firstStage) {
              throw new ChatScopeError('CONVERSATION_HAS_NO_STAGES', `Conversation "${convName}" has no stages.`);
            }

            // Load the first stage
            const stageNode = await findSystemNode(`conversations:${convName}:${firstStage}`);
            const stageData = (stageNode?.data as Record<string, unknown>) ?? {};

            // Load the prompt
            const promptRef = stageData.promptRef as string | undefined;
            let promptContent = '';
            if (promptRef) {
              const promptNode = await findSystemNode(promptRef);
              promptContent = promptNode?.content ?? '';
            } else if (stageNode?.content) {
              promptContent = stageNode.content;
            }

            let targetMemoryId = target.targetMemoryId;
            const sharedAppId = target.sharedAppId;
            // #2047: an unserveable boot prompt refuses before provisioning as well as chat writes.
            const chatServed = await serveChatPrompt(txCtx.db, agent, chatAppId, reportedModel, txCtx);
            if (target.ensureTarget) targetMemoryId = await target.ensureTarget(txCtx.db);

            // #3301 (refs #2895, Vera's ruling option a; cor:cht:010:02): an Agent's system memory is the Agent's
            // own definition, never a chat's target, on EVERY branch (session, shared, user, legacy item). One
            // check after selection covers them all, so a branch added later is covered too. Refused through the
            // same null as any unreadable target, so the answer discloses nothing. It sits BEFORE the chat write
            // and, in the user branch, a found system row means nothing is provisioned.
            if (targetMemoryId && await txCtx.db.agent.findFirst({ where: { systemMemoryId: targetMemoryId }, select: { id: true } })) {
              targetMemoryId = null;
            }

            if (!targetMemoryId) {
              throw new Error('No target memory available for this chat');
            }

            // Compile the prompt with Mustache against the target memory's data.
            //
            // Spec 017 D5: shared chats keep their allowedReadSet filter (no
            // personal memories); private chats retain the caller's read filter.
            // #1835 intersects either filter with targetMemoryId, so bare refs stay
            // in the holding memory without weakening the chat's authority gate.
            const actualHome = await txCtx.db.memory.findUnique({ where: { id: targetMemoryId }, select: { appId: true } });
            if (!actualHome || actualHome.appId !== chatAppId) throw new AgentNotFoundError(agentRef);
            let systemMessage = promptContent;
            if (promptContent.includes('{{')) {
              const access =
                chatScope === 'shared' && sharedAppId && txCtx.userId
                  ? chatScopeAccessFilter(
                      {
                        scope: 'shared',
                        memoryId: targetMemoryId,
                        appId: sharedAppId,
                        authorUserId: txCtx.userId ?? effectiveUserId,
                        agentId: resolvedAgentId,
                      },
                      {
                        knowledgeMemoryIds: await sharedChatKnowledgeMemoryIds(
                          txCtx.db, resolvedAgentId, sharedAppId!, txCtx.userId!,
                        ),
                        systemMemoryId,
                        appClassMemoryId: targetMemoryId, // for shared, chat.memoryId IS the app-class memory
                      },
                    )
                  : await memoryAccessFilter(txCtx);
              // #910: the first prompt reads the starter's own extracted values only.
              // #40: a served resolved read, so it counts toward the request's aggregate like any other.
              // Authorization/render reads use txCtx; the served-byte aggregate belongs to the original request.
              systemMessage = chargeRequestServed(ctx, promptContent, await compileTemplate(promptContent, null, targetMemoryId, txCtx.db, access, txCtx.userId ?? null));
            }

            // Build tool schema from hierarchical extraction spec
            // (agent-level config node + conversation-level + stage-level)
            const tools = await buildRespondToolSchema(script, convName, stageData);

            // Create chat node in the target memory. The loc needs a unique
            // suffix since two chats started in the same minute by the same user
            // on the same conversation would otherwise collide on (loc, memoryId).
            // Use the last 8 chars of a UUIDv7 (the random portion — the first
            // bytes are a timestamp and collide for calls in the same second).
            //
            // Sanitize `convName` to `[a-zA-Z0-9-]` before embedding in the
            // loc: ':' is the URN structural delimiter, and `myChats` /
            // chat_scope_backfill use `loc NOT LIKE '%:messages%'` to
            // distinguish chat-root nodes from message rows. A user-supplied
            // `conversationName` containing `:messages` would slip out of
            // both filters.
            const safeConvName = convName.replace(/[^a-zA-Z0-9-]/g, '-');
            const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
            const shortId = generateId().slice(-8);
            const chatName = `${ts}-${shortId}-${safeConvName}`;
            const chatLoc = `chats:${chatName}`;

            // Parent creation belongs to this transaction too; ancestor locks precede row writes.
            await lockAncestorsForCreateMany(tx, targetMemoryId, [chatLoc, `${chatLoc}:messages`]);
            await tx.$executeRawUnsafe('SAVEPOINT start_chat_parent');
            try {
              await txCtx.db.node.upsert({
                where: { loc_memoryId: { loc: 'chats', memoryId: targetMemoryId } },
                create: {
                  id: generateId(), memoryId: targetMemoryId, loc: 'chats',
                  name: 'chats', nodeType: 'record',
                },
                update: {},
              });
              await tx.$executeRawUnsafe('RELEASE SAVEPOINT start_chat_parent');
            } catch (err) {
              try {
                await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT start_chat_parent');
                await tx.$executeRawUnsafe('RELEASE SAVEPOINT start_chat_parent');
              } catch { throw err; } // Preserve the deciding error if the connection died.
              // #2476: only the cold-path race loss means the parent exists.
              if (!isNodeLocUniqueViolation(err)) throw err;
            }

            // Look up the conversation's goal for the initial goal stack entry
            const convGoals = (convData.goalDescriptions as string[]) ?? [];
            const initialGoal = convGoals[0] ?? `${convName} conversation`;

            // Create the chat node with initial goal stack and route history.
            // Spec 017: data.scope carries the chosen tier (FR-001/FR-002,
            // immutable post-creation). The target-memory selection above
            // routed the chat into the matching memory class (personal for
            // private, app for shared); data.scope is the denormalization
            // that lets chat-list endpoints surface the tier without joining
            // Memory.class per row (data-model.md §2).
            const initialChatData: Record<string, unknown> = {
              ...(startAiConfigChoice ? { aiConfigChoice: startAiConfigChoice } : {}),
              scope: chatScope,
              conversationName: convName,
              stageName: firstStage,
              userId: effectiveUserId,
              startedWithRevision: publishedLoc ?? null,
              createdAt: new Date().toISOString(),
              goalStack: [{
                description: initialGoal,
                createdBy: 'USER',
                createdAt: new Date().toISOString(),
                conversationUrn: `conversations:${convName}`,
                nodeUrn: `conversations:${convName}:${firstStage}`,
                status: 'ACTIVE',
              }],
              routeHistory: [{
                conversationUrn: `conversations:${convName}`,
                nodeUrn: `conversations:${convName}:${firstStage}`,
                action: 'ENTER',
                trigger: { type: 'CHAT_START', content: convName },
                timestamp: new Date().toISOString(),
              }],
            };

            // 005-agent-subscription FR-002: auto-provision an AgentSubscription
            // on the first user-attributed contact for (user, agent). Idempotent.
            // Skip for the "anonymous" sentinel — there is no User row.
            //
            // Spec 019: also skip when `isTestRun` is true. AgentSubscription is
            // the platform's license-grant entity, narrowed in
            // 2026-05-12-user-installing-app to "user is licensed to interact
            // with this Agent at all." A side-effect of clicking "Test" once
            // silently granting that license re-broadens what we narrowed.
            //
            // #1581: provisioned in the SAME transaction that creates the chat,
            // after the Agent gate above, so a chat that fails leaves no license.
            if (effectiveUserId !== 'anonymous' && !isTestRun) {
              await ensureAgentSubscription(tx, effectiveUserId, resolvedAgentId);
            }
            // #3501: names and conversational text use the SAME fresh encryption decision.
            await tx.$queryRaw`SELECT id FROM memories WHERE id=${targetMemoryId} FOR SHARE`;
            const stateInfo = await tx.memory.findUniqueOrThrow({ where: { id: targetMemoryId }, select: { id: true, isEncrypted: true } });
            const initialState = engineState(JSON.parse(JSON.stringify(initialChatData)), false);
            const initialData = { ...initialChatData };
            // #3557: the state row is the only home of every engine key, the two names included (no rollback mirror).
            for (const key of ENGINE_KEYS) delete initialData[key];
            const storedRoot = encryptNodeFields({ data: initialData }, stateInfo);
            const storedState = encryptNodeFields({ data: initialState }, stateInfo);
            const chatNodeId = generateId();
            startedNodes.push({ id: chatNodeId, loc: chatLoc, memoryId: targetMemoryId });
            await tx.node.create({
              data: {
                id: chatNodeId, memoryId: targetMemoryId, loc: chatLoc, name: chatName,
                nodeType: 'record',
                description: `Chat: ${convName}`,
                data: storedRoot.data as InputJsonValue,
                // #914: record the creator on the audit column too, not only
                // inside `data.userId`. The column survives encryption and is
                // what #915's audit expects to find. It stays PROVENANCE — the
                // chat's creator is never an authorization gate (cor:acl:030:01),
                // because every member of the host may post here.
                createdBy: txCtx.userId ?? null,
              },
            });
            // #5027 Ask 6: the chat records its Agent, the one the turn lookup and myChats read first.
            await tx.chatRootCounter.create({data:{chatRootNodeId:chatNodeId,agentId:resolvedAgentId}});
            await tx.chatRootEngineState.create({ data: { chatRootNodeId: chatNodeId, state: storedState.data as InputJsonValue } });
            // #2047: the chat's record, written with the chat so neither exists without the other (R37).
            if (chatServed) {
              await recordServedPrompt(tx, { kind: 'CHAT', chatId: chatNodeId, appId: chatAppId, agentId: resolvedAgentId }, chatServed.served, chatServed.variables);
            }
            // Create the messages parent (so the chat subtree is well-formed)
            const messagesNodeId = generateId();
            startedNodes.push({
              id: messagesNodeId, loc: `${chatLoc}:messages`, memoryId: targetMemoryId,
            });
            await tx.node.create({
              data: {
                id: messagesNodeId, memoryId: targetMemoryId, loc: `${chatLoc}:messages`,
                name: 'messages', nodeType: 'record',
                createdBy: txCtx.userId ?? null,
              },
            });
            return { chatId: chatLoc, systemMessage: chatServed.text + '\n\n' + systemMessage, tools, conversationName: convName, stageName: firstStage };

          });
        } catch (error) {
          if (error instanceof ChatAuthorityScopeChanged) continue;
          throw error;
        }
      }
      await pendingEdgeRepairs.run(ctx.db);
      if (!startedResult) throw new Error('The Agent\'s access changed repeatedly while starting the chat; retry.');

      // #1061 — starting a chat creates two real nodes (the chat record and its
      // messages parent), so it is two writes.
      nodesUsed(ctx.db, 'write', startedNodes, ctx);

      return startedResult;
    },

    sendChatMessage: async (
      _: unknown,
      { chatId, userMessage, llmModel, aiConfigChoice, turnFence, welcome, admit }: {
        chatId: string; userMessage: string; llmModel?: string | null; aiConfigChoice?: string | null;
        // #1418: internal (not in the SDL), for `runChatTurn`: run at the end of every write transaction of this send.
        turnFence?: ChatTurnFence;
        welcome?: boolean;
        /** #6531: internal (not in the SDL), for `runChatTurn`: throws to refuse the request before anything is written. */
        admit?: (request: { systemMessage: string; tools: unknown; messageHistory: Array<{ role: 'user' | 'assistant'; content: string }> }) => Promise<void>;
      },
      ctx: Context,
    ) => {
      // #7051: the key of an organization App takes turns in its own App's shared chats (QPX B). Any other userless
      // principal (a host key, a session-bound key, a personal App's key) keeps the role check's FORBIDDEN.
      const keyTurn = !ctx.userId && !!ctx.appId && await appKeyMayTakeChatTurns(ctx);
      if (!keyTurn) requireRole(ctx, 'READER');
      // Each turn reports independently: omission/null means empty, never an inferred model.
      const reportedModel = clientReportedChatModel(llmModel);

      // Find the chat node
      // #829: narrow to chats this caller is entitled to BEFORE picking one.
      // `loc` is unique per memory, so an attacker who learns a chat id could
      // plant a node at that loc; filtering by entitlement first means it can
      // neither be picked nor block the read. The site's own gate still runs.
      const chatNode = pickChatNode(
        await ctx.db.node.findMany({
          where: keyTurn ? appKeyChatLocFilter(chatId, await appKeyTenant(ctx)) : await chatLocFilter(ctx.db, chatId, ctx),
          // Oldest wins — a planted duplicate is always newer (#829).
          orderBy: { createdAt: 'asc' as const },
          take: 2,
        }),
        chatId,
      );
      if (!chatNode) throw chatNotFoundError();
      // #7051: the key's admission (the person it may act for, judged now) stands where the memory write check stands; a
      // refusal is the one CHAT_NOT_FOUND. The mark rides on every message this turn writes.
      const sentByApp: SentByApp | null = keyTurn ? await admitAppKeyChatTurn(ctx, chatNode) : null;
      // #7051: the chat's AI config choice is a person's (cor:dmo:050:10); a key may not set it. Refused before anything is
      // written; the chat's stored choice still applies.
      if (keyTurn && aiConfigChoice != null) {
        throw new GraphQLError('An App key cannot set a chat\'s AI config choice; the chat\'s stored choice applies.', { extensions: { code: 'BAD_USER_INPUT', field: 'aiConfigChoice' } });
      }
      // #1717: a chat has no ACL of its own (cor:acl:030:01) — writing it is
      // writing its host memory, so it takes CURRENT write access there. The
      // lookup's author and memory-creator arms only narrow candidates; they
      // outlive membership, so they must never be the grant.
      if (!keyTurn) await requireChatHostWrite(ctx, chatNode.memoryId);
      const inTx = fencedChatTx(await chatWriteTx(ctx, chatNode.memoryId, keyTurn ? chatNode : undefined), turnFence);

      // Decrypt the chat node's metadata (`data`; the engine names live in the state row, #3557) if the memory is encrypted.
      const memEncInfo = await getMemoryEncryptionInfo(ctx.db, chatNode.memoryId);
      if (memEncInfo.isEncrypted) translateSessionExpired(memEncInfo.id, () => decryptNodeFields(chatNode, memEncInfo));

      // #919: rebound below to the copy read under the chat lock. Before that point this copy supplies only the
      // immutable `scope` and `startedWithRevision`, plus (#3557) the legacy names for a root with NO state row; the
      // routing names themselves come from the state row (`readTurnNames`), and the locked re-check below judges them again.
      let chatData = (chatNode.data as Record<string, unknown>) ?? {};

      // Spec 017 — chat-scope invariant gate (data-model.md §I-1):
      // assert the chat-root node's stored scope matches the holding
      // memory's class before doing any work. `allowMissingScope: true`
      // covers pre-feature chats whose `data.scope` is undefined until
      // the Phase 6 backfill runs (T036/T037); after backfill every chat
      // has an explicit scope and the legacy path falls cold.
      const chatScopeCheckMemory = await ctx.db.memory.findUniqueOrThrow({
        where: { id: chatNode.memoryId },
        select: { class: true },
      });
      validateChatScopeInvariants({
        scope: chatData.scope as 'private' | 'shared' | undefined,
        memoryClass: chatScopeCheckMemory.class,
        allowMissingScope: true,
      });
      const chatRef = { id: chatNode.id, memoryId: chatNode.memoryId, loc: chatNode.loc };

      // #3654: resolved before the first write (was after the user message). Find the agent that owns this chat. Two ways a memory can belong
      // to an agent: (1) it's a user memory via userMemoryOfAgentId, or
      // (2) legacy — it's attached as a regular memoryItem with role
      // read-write. Check the user-memory path first since that's the
      // canonical portal chat path.
      const memory = await ctx.db.memory.findUnique({ where: { id: chatNode.memoryId } });
      if (!memory) throw new Error('Memory not found');
      // #3957 (cor:dmo:050:10): a person who may send this chat's user turns stores its AI config choice. Judged
      // before the first write of the turn; applied with the user message below, so this turn already follows it.
      const sendAiConfigChoice = aiConfigChoice == null
        ? null
        : await normalizeChatAiConfigChoice(ctx.db, memory.appId ?? null, aiConfigChoice).catch(rethrowAiConfigTyped);
      // #4076: one shared lookup (resolve, deleted = none, licence). Personal/legacy turns already refused a
      // deleted Agent through the serve gate before any write (#3654); keep that refusal. App-class chats retain their empty result.
      const { agent, deletedAgentId } = await resolveChatHomeAgent(ctx.db, memory, undefined, chatNode.id);
      if (memory.class !== 'app' && deletedAgentId) throw new AgentNotFoundError(deletedAgentId);
      // #4070: an App-less home the caller can no longer reach is refused here, before the pinned revision is read.
      await refuseUnreachableChatHomeAgent(ctx.db, memory, agent, ctx);
      const systemMemoryId = agent ? (agent as any).systemMemoryId as string : null;

      // Pin to version: if the chat was started with a published revision,
      // read from that snapshot so mid-conversation publishes don't change
      // the prompts/stages under the user.
      const startedWithRevision = chatData.startedWithRevision as string | null;
      const script = systemMemoryId ? await loadChatScript(ctx.db, systemMemoryId, startedWithRevision) : null;

      async function findSystemNode(loc: string) {
        return script ? script.node(loc) : null;
      }

      // #3654: choose the fallback re-route target BEFORE any write, so the gate below sees the stage this turn will serve.
      // Pure reads; the chat root is updated only after the user message lands (see below).
      // #3557 R1: from the state row (the names are no longer mirrored into the root's data); legacy data only without a row.
      const { conversationName: preConvName, stageName: preStageName } = await readTurnNames(ctx.db, chatNode, memEncInfo, chatData);
      let rerouteTarget: { convName: string; firstStage: string } | null = null;
      if (systemMemoryId && !welcome) {
        const currentConv = await findSystemNode(`conversations:${preConvName}`);
        const currentConvData = (currentConv?.data as Record<string, unknown>) ?? {};
        if (currentConvData.isFallback === true) {
          // Scan all conversations for a goal match
          const allConvNodes = topLevelConversations(await script!.nodesByPrefix('conversations:'));
          // #3405: both scans below walk top-level conversations in code-unit `loc` order
          // (cor:cht:030:02 step 3), so the first match and the default are deterministic.

          const msgLower = userMessage.toLowerCase();
          let bestMatch: { convName: string; firstStage: string } | null = null;

          for (const conv of allConvNodes) {
            const cd = (conv.data as Record<string, unknown>) ?? {};
            if (cd.isSetup === true || cd.isFallback === true) continue;
            const signals = (cd.goalSignals as string[]) ?? [];
            const goals = (cd.goalDescriptions as string[]) ?? [];
            // Simple keyword matching: check if any signal appears in the message
            const matched = signals.some((s) => msgLower.includes(s.toLowerCase())) ||
              goals.some((g) => msgLower.includes(g.toLowerCase().split(' ').slice(0, 3).join(' ')));
            if (matched) {
              const stages = (cd.stageOrder as string[]) ?? [];
              if (stages[0]) {
                bestMatch = { convName: conv.loc.split(':')[1], firstStage: stages[0] };
                break;
              }
            }
          }

          // If no signal matched but the message is substantive (more than
          // a greeting), try picking the first non-setup, non-fallback
          // conversation as a reasonable default.
          if (!bestMatch && userMessage.trim().split(/\s+/).length >= 4) {
            for (const conv of allConvNodes) {
              const cd = (conv.data as Record<string, unknown>) ?? {};
              if (cd.isSetup === true || cd.isFallback === true) continue;
              const stages = (cd.stageOrder as string[]) ?? [];
              if (stages[0]) {
                bestMatch = { convName: conv.loc.split(':')[1], firstStage: stages[0] };
                break;
              }
            }
          }
          rerouteTarget = bestMatch;
        }
      }

      // #3654: the serve gate (canChatWithAgent, the licence check, the served boot prompt) runs BEFORE any write of this turn,
      // so a refused turn persists nothing: no user message, no message-count bump, no re-route, no served-prompt record.
      // The scope is as built (every turn, every App type; cor:dmo:050:02 is Proposed, not ruled). The stage test includes the
      // fallback re-route target chosen above, so a turn that only gains its stage by re-routing is gated before the write too.
      let chatServed: Awaited<ReturnType<typeof serveChatPrompt>> | null = null;
      if (agent && systemMemoryId && ((preConvName && preStageName) || rerouteTarget)) {
        chatServed = await serveChatPrompt(ctx.db, agent, memory?.appId ?? null, reportedModel, ctx);
      }

      // #914: the SENDER, not the chat's creator (see where the message is written below).
      const senderUserId = ctx.userId ?? null;
      // The newest messages first, the order the model's window is cut in. Also how a moved transcript is told (#6531).
      const historyWindow = {
        where: { loc: { startsWith: escapePrismaLikePattern(`${chatId}:messages:`) }, memoryId: chatNode.memoryId, deletedAt: null },
        orderBy: [
          { seq: { sort: 'desc' as const, nulls: 'last' as const } },
          { createdAt: 'desc' as const },
          { loc: 'desc' as const },
        ],
      };
      const charged = new Set<string>();
      // The model request for a stage: its system prompt, its tools and the newest messages, plus `pending`, a message
      // this send has not written yet (#6531). Reads only.
      const buildRequest = async (activeConvName: string, activeStageName: string, pending?: string) => {
        let systemMessage = '';
        let tools = null;

        if (systemMemoryId && activeConvName && activeStageName) {
          const stageNode = await findSystemNode(`conversations:${activeConvName}:${activeStageName}`);
          const stageData = (stageNode?.data as Record<string, unknown>) ?? {};

          // Load prompt
          const promptRef = stageData.promptRef as string | undefined;
          let promptContent = '';
          if (promptRef) {
            const promptNode = await findSystemNode(promptRef);
            promptContent = promptNode?.content ?? '';
          } else if (stageNode?.content) {
            promptContent = stageNode.content;
          }

          // Compile with data.
          //
          // Spec 017 D5 — retrieval-time enforcement: for SHARED chats,
          // narrow the access filter to the chat's allowedReadSet so a
          // Mustache reference cannot resolve against the caller's
          // personal memory. PRIVATE chats keep memoryAccessFilter; #1835
          // intersects either filter with the holding memory. See chat-scope.ts:
          // chatScopeAccessFilter for the full rationale.
          const isShared = chatData.scope === 'shared';
          let access: Record<string, unknown>;
          if (isShared && agent) {
            if (!memory.appId) throw new Error('Shared chat has no App');
            access = chatScopeAccessFilter(
              {
                scope: 'shared',
                memoryId: chatNode.memoryId,
                appId: memory.appId,
                authorUserId: (chatData.userId as string) ?? '',
                agentId: agent.id,
              },
              {
                knowledgeMemoryIds: await sharedChatKnowledgeMemoryIds(
                  ctx.db, agent.id, memory.appId, senderUserId ?? '',
                ),
                systemMemoryId,
                appClassMemoryId: chatNode.memoryId, // chat IS in the app-class memory
              },
            );
          } else {
            access = await memoryAccessFilter(ctx);
          }
          if (promptContent.includes('{{')) {
            // #910: the sender's own extracted values, never another participant's
            // (the same identity the user message is attributed to, #914).
            // #40: a served resolved read, so it counts toward the request's aggregate like any other.
            systemMessage = await compileTemplate(promptContent, null, chatNode.memoryId, ctx.db, access, senderUserId);
            // A rebuild that compiles the same text serves it once, so it is charged once.
            if (!charged.has(systemMessage)) charged.add(chargeRequestServed(ctx, promptContent, systemMessage));
          } else {
            systemMessage = promptContent;
          }

          if (agent) {
            chatServed ??= await serveChatPrompt(ctx.db, agent, memory?.appId ?? null, reportedModel, ctx);
            systemMessage = chatServed.text + '\n\n' + systemMessage;
          }

          // Build tools from hierarchical extraction spec
          tools = await buildRespondToolSchema(script!, activeConvName, stageData);
        }

        // Build message history — the most recent MODEL_HISTORY_LIMIT messages.
        // For encrypted memories, decrypt each message's content before
        // formatting.
        //
        // #1111: this used to sort ASCENDING and `take` from the head, which is
        // the OLDEST N, not the newest. Past the cap the model was handed the
        // opening of the conversation on every turn and never saw the message it
        // was being asked to answer — the user's current turn is written to the
        // transcript above, so it fell outside the window along with everything
        // else recent. Same defect as the `chatHistory` reader; fixed the same
        // way, and for the same reason the inversion covers all three keys:
        // (seq, createdAt, loc) is a total order, so taking from the far end and
        // reversing yields exactly the last N.
        //
        // #919: the deterministic tiebreak the chatHistory reader uses — the
        // model's view of the transcript must not reorder between turns.
        //
        // `nulls: 'last'` is load-bearing here for the same reason it is in
        // `chatHistory`, and the consequence is sharper: `Node.seq` is nullable
        // and Postgres sorts NULLs FIRST on DESC, so a chat holding 50+ null-seq
        // legacy rows would fill the model's whole window with them and exclude
        // the just-appended user turn — the exact defect this change fixes,
        // returning by a different door. A row with no counter predates the
        // counter, so it sorts OLDEST. (Codex P2 on PR #1112.)
        const messages = await ctx.db.node.findMany({
          ...historyWindow,
          take: MODEL_HISTORY_LIMIT,
          select: { id: true, loc: true, content: true, data: true, seq: true, nodeType: true, memoryId: true },
        });
        const newestId = messages[0]?.id ?? null;
        // Chronological again: the window is the newest N, but a model reads a
        // transcript oldest-first like everyone else.
        messages.reverse();
        if (memEncInfo.isEncrypted) {
          for (const m of messages) translateSessionExpired(memEncInfo.id, () => decryptNodeFields(m, memEncInfo));
        }

        // Role detection is agent-agnostic (Constitution Invariant #14):
        // - Primary: read `data.role` from the message node. New messages
        //   created post-cleanup always carry this.
        // - Fallback: the loc/name suffix produced by the message-create
        //   path is deterministic — assistant messages always end with
        //   `-assistant`. Anything else is a user message (or a summary,
        //   which we treat as user to preserve pre-cleanup behavior).
        // - Legacy messages without `data.role` and without the suffix
        //   (vanishingly rare; only present in pre-006 fixtures) default
        //   to 'user'.
        const messageHistory = messages.map((m) => {
          const data = (m.data as { role?: unknown } | null) ?? null;
          const explicitRole = typeof data?.role === 'string' ? data.role : null;
          const role: 'user' | 'assistant' =
            explicitRole === 'assistant'
              ? 'assistant'
              : explicitRole === 'user'
                ? 'user'
                : (m.loc.split(':').pop() ?? '').endsWith('-assistant')
                  ? 'assistant'
                  : 'user';
          return { role, content: m.content ?? '' };
        });
        if (pending !== undefined) messageHistory.push({ role: 'user', content: pending });
        return { request: { systemMessage, tools, messageHistory: messageHistory.slice(-MODEL_HISTORY_LIMIT) }, newestId };
      };

      // #6531: an admitting caller (`runChatTurn`) judges the whole request BEFORE the first write, so a refusal persists
      // nothing, and what it admitted is what is returned after the write: the reserved size is the size the model is
      // given. The request is built and reserved outside the chat lock. Under it, a write only checks that the stage and
      // the newest message are still the ones built from; if not, it rolls back and the request is built again.
      let admitted: Awaited<ReturnType<typeof buildRequest>> | null = null;
      let builtFrom = { conversationName: preConvName || '', stageName: preStageName || '' };
      const admitRequest = async () => {
        const rerouted = rerouteTarget && builtFrom.conversationName === (preConvName || '') ? rerouteTarget : null;
        admitted = await buildRequest(rerouted?.convName ?? builtFrom.conversationName, rerouted?.firstStage ?? builtFrom.stageName, welcome ? undefined : userMessage);
        await admit!(admitted.request);
      };
      const refuseStale = async (tx: Prisma.TransactionClient, locked: Record<string, unknown>) => {
        if (!admit) return;
        const now = { conversationName: (locked.conversationName || '') as string, stageName: (locked.stageName || '') as string };
        const newest = await tx.node.findFirst({ ...historyWindow, select: { id: true } });
        if (!isDeepStrictEqual(now, builtFrom) || (newest?.id ?? null) !== admitted!.newestId) throw new StaleChatRequest(now);
      };
      const writeAdmitted = async <T>(write: () => Promise<T>): Promise<T> => {
        if (!admit) return write();
        for (let attempt = 1; ; attempt++) {
          await admitRequest();
          try {
            return await write();
          } catch (e) {
            if (!(e instanceof StaleChatRequest)) throw e;
            if (attempt === 3) throw new GraphQLError('This chat kept changing while the turn was being prepared; send it again.', { extensions: { code: 'CHAT_TURN_BUSY', retryable: true } });
            builtFrom = e.now;
          }
        }
      };

      // Save user message. When the memory is encrypted we need to encrypt
      // the message content AND the chat node's updated `data`.
      // The `data.role` field is what the message-history reader uses to
      // decide user-vs-assistant — agent-agnostic per Constitution Invariant
      // #14 (no hardcoded agent names anywhere in the platform).
      //
      // #914 — the SENDER, not the chat's creator.
      //
      // Every chat in a multi-human memory is a group chat: a chat has no
      // ACL of its own, so read AND write both fall through the host
      // memory's per-class rules, and any member of an app-class host may
      // post into any chat in it (cor:acl:030:01). This path used to stamp
      // every user turn with `chatData.userId` — the id `startChat` stored
      // for whoever CREATED the chat — so a second participant's messages
      // were recorded under the creator's identity. Not merely unattributed:
      // confidently wrong, which is worse than a NULL that says "unknown".
      //
      // `createdBy` is the authoritative home (a plain column, so it stays
      // readable in an encrypted memory, unlike anything inside `data`).
      // Null when the caller carries no user identity — e.g. an App-key
      // principal — which reads as "unknown", never as the creator.
      const newMsgFields = encryptNodeFields(
        {
          content: userMessage,
          // `authorUserId` is a convenience for transcript readers that
          // already decrypt `data` — it rides the same encryption as the
          // rest, so `createdBy` above remains the attribution of record.
          // Omitted rather than blanked when there is no user identity, so
          // absent never reads as a claim.
          data: { role: 'user', ...(senderUserId ? { authorUserId: senderUserId } : {}), ...(sentByApp ? { sentByApp } : {}) },
        },
        memEncInfo,
      );
      // #919: the number is allocated INSIDE the transaction that inserts,
      // under the chat lock, and written back there — so two concurrent sends
      // can no longer derive the same `seq` (arbitrary transcript order) or
      // land the same value in `messageCount` (a permanent under-count that
      // also shifts the summarization trigger and the `chat.message_count`
      // edge operand). The lock is the ancestor-path lock this insert already
      // took for #664/#752 — a message lands under `${chatId}:messages`, whose
      // ancestors include the chat root, so a concurrent non-recursive delete
      // of the chat still can't orphan it. See src/lib/chatRoot.ts.
      //
      // The suffix is the ROLE, mirroring `-assistant`, not an identity.
      // A loc is an address that lands in URNs, portal links, and search;
      // embedding a user id there both leaked it into those surfaces and
      // invited exactly this bug — reading the address as if it were the
      // author. Nothing ever parsed the id out of it: both transcript
      // readers take `data.role` first and fall back only to "does the
      // suffix end in `-assistant`", so `-user` is read identically to the
      // old `-<userId>` form and legacy rows keep resolving unchanged.
      //
      // The short random component predates the atomic allocation (#916 added
      // it while two sends could still derive the same `msgNum` and collide on
      // `@@unique([loc, memoryId])`, losing a message). It is no longer what
      // keeps locs unique, and it stays anyway: a loc is an immutable address,
      // so churning the format a second time buys nothing, and it remains a
      // cheap backstop for any future write path that skips the allocator.
      // #1061 — the message node's id + loc are minted inside the allocation
      // closure; they escape so the write is recorded once it has committed.
      let userMsgRef: { id: string; loc: string; memoryId: string } | null = null;
      const allocatedChatData = await writeAdmitted(async () => welcome ? await withChatRootLock(ctx.db, chatRef, memEncInfo, async ({ tx, chatData: fresh }) => {
        if (await chatHasLiveMessage(tx, chatNode.memoryId, chatId)) throw new GraphQLError('Welcome is only available for an empty chat.', { extensions: { code: 'BAD_USER_INPUT', field: 'userMessage' } });
        // #6395: the serve gate again on the stage read under the lock, as the append path does: a stage that appeared since the
        // early read is gated here, before the choice is stored, so a refusal rolls the transaction back and nothing persists.
        if (!chatServed && agent && systemMemoryId && fresh.conversationName && fresh.stageName) {
          chatServed = await serveChatPrompt(ctx.db, agent, memory?.appId ?? null, reportedModel, ctx);
        }
        await refuseStale(tx, fresh);
        const next = sendAiConfigChoice === null ? fresh : { ...fresh, aiConfigChoice: sendAiConfigChoice };
        return { chatData: sendAiConfigChoice === null ? undefined : next, value: next };
      }, { inTx }) : (await appendChatMessage(
        ctx.db,
        chatRef,
        memEncInfo,
        async ({ tx, seq, msgNum, chatData: lockedChatData }) => {
          // #3654: the stage the turn will serve is judged on the root read under the chat lock. A stage that appeared since the
          // early read (a concurrent turn moved the chat) is gated HERE, before the insert, so the refusal rolls the whole
          // transaction back: nothing persists. Only a chat the early gate skipped (no stage then) reaches this.
          if (!chatServed && agent && systemMemoryId && lockedChatData.conversationName && lockedChatData.stageName) {
            chatServed = await serveChatPrompt(ctx.db, agent, memory?.appId ?? null, reportedModel, ctx);
          }
          await refuseStale(tx, lockedChatData);
          const msgId = generateId();
          const msgLoc = `${chatId}:messages:${msgNum}-${generateId().slice(-8)}-user`;
          userMsgRef = { id: msgId, loc: msgLoc, memoryId: chatNode.memoryId };
          await tx.node.create({
            data: {
              id: msgId, memoryId: chatNode.memoryId,
              loc: msgLoc,
              name: `${msgNum}-user`,
              nodeType: 'record', content: newMsgFields.content ?? null,
              data: (newMsgFields.data ?? null) as InputJsonValue,
              seq,
              createdBy: senderUserId,
            },
          });
        },
        { inTx },
      )).chatData);
      // A chat turn IS a node write on the chat's memory.
      nodesUsed(ctx.db, 'write', userMsgRef ? [userMsgRef] : [], ctx);
      // Everything downstream reads the copy the allocation committed, not the
      // pre-lock one — a turn that raced us has already been folded in.
      chatData = allocatedChatData;
      // #3965 (documented disposition; cor:dmo:050:10 needs only that a turn uses the chat's STORED config): this is a second
      // write, after the user message has committed and before the stage loads or any model call. If it throws, the message is
      // kept, no turn runs, and the chat's previous choice stands. A caller resends the choice, not the message (the message is stored; the choice rides on the next sendChatMessage). It is not moved
      // into the allocation transaction: nothing in the law asks for that, and a turn never runs under a choice that was not stored.
      if (!welcome && sendAiConfigChoice !== null && chatData.aiConfigChoice !== sendAiConfigChoice) {
        // A fresh read under the chat lock (#919): contribute this one key, never replay a stale blob.
        chatData = await updateChatRootData(ctx.db, chatRef, memEncInfo, (fresh) => ({ ...fresh, aiConfigChoice: sendAiConfigChoice }), { inTx });
      }
      const convName = chatData.conversationName as string;
      const stageName = chatData.stageName as string;


      // If the chat is in a fallback conversation, try to re-route on
      // every turn. The user may have clarified their intent — check if
      // any non-fallback conversation's goalSignals match the message.
      let activeConvName = convName;
      let activeStageName = stageName;
      // #3654: the target was chosen before the first write (so the gate sees it); apply it only when no concurrent turn
      // already moved the chat off the conversation it was chosen from.
      if (rerouteTarget && convName === preConvName) {
        const bestMatch = rerouteTarget;
        activeConvName = bestMatch.convName;
        activeStageName = bestMatch.firstStage;
        // Update the chat node to reflect the re-route. #919: apply the
        // re-route to a FRESH read under the chat lock — writing the blob
        // we read before the allocation would roll back a turn that
        // committed since, `messageCount` included.
        chatData = await updateChatRootData(ctx.db, chatRef, memEncInfo, (fresh) => {
          const next = {
            ...fresh,
            conversationName: activeConvName,
            stageName: activeStageName,
            lastMessageAt: new Date().toISOString(),
          };
          appendRouteEntry(next, {
            conversationUrn: `conversations:${activeConvName}`,
            nodeUrn: `conversations:${activeConvName}:${activeStageName}`,
            action: 'ENTER',
            trigger: { type: 'FALLBACK_REROUTE', content: userMessage.slice(0, 100) },
          });
          return next;
        }, { inTx });
      }

      const request = (admitted ?? await buildRequest(activeConvName, activeStageName)).request;
      // Re-served on each chat turn so a newly approved revision takes effect.
      // #2047: the same refusal as a bind; and a chat records again only when its revision or filled values CHANGED (R37, #3096), never per unchanged message.
      if (agent && systemMemoryId && activeConvName && activeStageName && chatServed) {
        // None when the admitted request had no stage and another writer gave the chat one after the write.
        await recordChatServedIfChanged(ctx.db, chatNode.id, agent.id, memory?.appId ?? null, chatServed);
      }

      // SUMMARIZATION IS DISARMED, deliberately (#1115; @Holger's call
      // 2026-09-04: neutralize now, design later).
      //
      // The loop this used to start makes the transcript LONGER. Firing it told
      // the caller to produce a summary and POST it back via `saveChatSummary`,
      // which writes an `abstract` node under `${chatId}:messages:` — and
      // nothing anywhere reads that node back AS a summary:
      //
      //   * no predicate excludes the messages a summary covers; the window
      //     query above is the whole `:messages:` subtree;
      //   * role detection has no summary branch, so the node falls through to
      //     'user' (see the comment at that site, which says so outright).
      //
      // So the model received the summary as one more user turn ALONGSIDE
      // everything it summarised, and it competed for the 50-message window
      // with the recent messages it was supposed to replace.
      //
      // Not removed, because the loop is BUILT on the client side: hadron-portal
      // calls `saveChatSummary` and reads this field, and three hadron-docs
      // pages document it. Returning null breaks the loop at its first link
      // without a breaking schema change — the field stays nullable and every
      // caller already handles its absence, since it was absent 19 turns in 20.
      //
      // Nothing is lost by disarming it. Measured 2026-09-04: ZERO summary
      // nodes have ever been written, in production or dev, and the longest
      // ordinary chat in production is 11 messages — so the 20-message trigger
      // has never fired. This removes a latent regression rather than a
      // capability: the first real chat to reach 20 messages would have started
      // growing its own transcript.
      //
      // What re-arming needs is a DESIGN, not a flag, and #1115 states it:
      // does a summary REPLACE the messages it covers or sit alongside a
      // smaller window; what marks the covered range (today `messageCount`
      // lives only in the node's NAME, which is not a queryable boundary); and
      // should `chatHistory` hide summaries from human readers.
      const summarizationNeeded = null;

      return { ...request, summarizationNeeded };
    },

    processChatResponse: async (
      _: unknown,
      {
        chatId, toolResponse, onAssistantMessage, onAssistantMessageInTx, turnFence, welcomeOnly,
      }: {
        chatId: string;
        toolResponse: Record<string, unknown>;
        /** #1418: internal only (not in the SDL), as on `sendChatMessage`: run at the end of every write transaction. */
        turnFence?: ChatTurnFence;
        /**
         * #1418: internal only, for `runChatTurn`, which applies its reply through this one path and records the assistant
         * message it wrote. Not in the SDL, so no client can pass it; called once the assistant message has committed.
         */
        onAssistantMessage?: (messageId: string) => void;
        /** #6146: persist the turn reference in the message transaction, before the claim fence. */
        onAssistantMessageInTx?: (tx: Prisma.TransactionClient, messageId: string) => Promise<void>;
        /**
         * #6395 (QGN A): internal only. The reply is a welcome: under the chat lock, before it is stored, a live message that
         * got there first supersedes it. The greeting is then not stored and the turn is refused WELCOME_SUPERSEDED.
         */
        welcomeOnly?: boolean;
      },
      ctx: Context,
    ) => {
      // #7051: as in sendChatMessage.
      const keyTurn = !ctx.userId && !!ctx.appId && await appKeyMayTakeChatTurns(ctx);
      if (!keyTurn) requireRole(ctx, 'READER');

      // #829: narrow to chats this caller is entitled to BEFORE picking one.
      // `loc` is unique per memory, so an attacker who learns a chat id could
      // plant a node at that loc; filtering by entitlement first means it can
      // neither be picked nor block the read. The site's own gate still runs.
      const chatNode = pickChatNode(
        await ctx.db.node.findMany({
          where: keyTurn ? appKeyChatLocFilter(chatId, await appKeyTenant(ctx)) : await chatLocFilter(ctx.db, chatId, ctx),
          // Oldest wins — a planted duplicate is always newer (#829).
          orderBy: { createdAt: 'asc' as const },
          take: 2,
        }),
        chatId,
      );
      if (!chatNode) throw chatNotFoundError();
      // #7051: the key's admission (the person it may act for, judged now) stands where the memory write check stands; a
      // refusal is the one CHAT_NOT_FOUND. The mark rides on every message this turn writes.
      const sentByApp: SentByApp | null = keyTurn ? await admitAppKeyChatTurn(ctx, chatNode) : null;
      // #1717: a chat has no ACL of its own (cor:acl:030:01) — writing it is
      // writing its host memory, so it takes CURRENT write access there. The
      // lookup's author and memory-creator arms only narrow candidates; they
      // outlive membership, so they must never be the grant.
      if (!keyTurn) await requireChatHostWrite(ctx, chatNode.memoryId);
      const inTx = fencedChatTx(await chatWriteTx(ctx, chatNode.memoryId, keyTurn ? chatNode : undefined), turnFence);

      const memEncInfo = await getMemoryEncryptionInfo(ctx.db, chatNode.memoryId);
      if (memEncInfo.isEncrypted) translateSessionExpired(memEncInfo.id, () => decryptNodeFields(chatNode, memEncInfo));

      // #919: rebound below to the copy read under the chat lock (see
      // sendChatMessage). Only `scope`, which is immutable, is read before.
      let chatData = (chatNode.data as Record<string, unknown>) ?? {};

      // Spec 017 — chat-scope invariant gate (see sendChatMessage for
      // the rationale). The write side (extracted data lands in
      // chatNode.memoryId, line below at line ~4055) is bounded by the
      // chat's holding memory by construction; the validate-call here
      // ensures no corrupted chat-root can slip past.
      //
      // ── Phase-4/T015 (deferred from Phase 3) ──────────────────────
      // When the shared-chat branch lands and tools that accept a
      // memoryUrn/memoryId argument are added to the chat-tool schema,
      // this is the point where each such tool-handler dispatch MUST
      // pass through `allowedReadSet(chat)` and reject any out-of-set
      // reference before any DB content read. The chat-API surface
      // today only exposes the `respond` tool (which takes no memory
      // argument), so the gate has no current target — but the hook
      // belongs here.
      const chatScopeCheckMemory = await ctx.db.memory.findUniqueOrThrow({
        where: { id: chatNode.memoryId },
        select: { class: true },
      });
      validateChatScopeInvariants({
        scope: chatData.scope as 'private' | 'shared' | undefined,
        memoryClass: chatScopeCheckMemory.class,
        allowMissingScope: true,
      });

      const chatRef = { id: chatNode.id, memoryId: chatNode.memoryId, loc: chatNode.loc };

      // #3992 (cor:cht:020:01 step 2): `message` is a required JSON string, the contract the `respond` tool schema
      // publishes. Missing, null or non-string is refused BEFORE any write (no turn, merge, routing or history).
      // The text names the field and type only: never the value or model text. An empty or whitespace-only string
      // is a valid string and is recorded as sent. The other fields below keep their casts (separate issue).
      if (typeof toolResponse.message !== 'string') {
        throw new GraphQLError('processChatResponse: toolResponse.message is required and must be a string.', {
          extensions: { code: 'BAD_USER_INPUT', field: 'message', expectedType: 'string' },
        });
      }
      const message = toolResponse.message;
      const data = toolResponse.data as Record<string, unknown> | undefined;
      // #5733: the extracted data is merged into the chat's stored data; a `__proto__` key would be dropped by the Json
      // writer (and set a prototype in the merge). After the write gate, before the assistant turn is written.
      assertNoReservedJsonKey({ 'toolResponse.data': data });
      const onTrack = toolResponse.onTrack as boolean | undefined;
      const offTrackReason = toolResponse.offTrackReason as string | undefined;

      // Save assistant message (encrypted when memory is encrypted).
      // `data.role = 'assistant'` is what the message-history reader uses
      // to identify the role — agent-agnostic per Constitution Invariant
      // #14 (no hardcoded agent names anywhere in the platform).
      const encMsg = encryptNodeFields(
        { content: message, data: { role: 'assistant', ...(sentByApp ? { sentByApp } : {}) } },
        memEncInfo,
      );
      // #919: the assistant turn allocates its number the same way a user turn
      // does — inside the inserting transaction, under the chat lock (which is
      // still the #664/#752 ancestor-path lock, so an ancestor delete can't
      // orphan the message). The two paths shared the counter and so shared the
      // race: a user send interleaved with an assistant turn produced two
      // messages at the same `seq`.
      // #914: `createdBy` is deliberately left unset on the assistant turn.
      // The platform authored it, and cor:dmo:010:01 admits the system as an
      // author — so NULL here means "the platform", not "unrecorded". Do NOT
      // stamp the sending user: that would assert a human wrote the model's
      // words. (Which user prompted it is recoverable from the preceding
      // message's `seq`.)
      // #1061 — as for the user turn above; see the note on attribution below.
      let assistantMsgRef: { id: string; loc: string; memoryId: string } | null = null;
      const { seq: messageCount, chatData: allocatedChatData } = await appendChatMessage(
        ctx.db,
        chatRef,
        memEncInfo,
        async ({ tx, seq, msgNum }) => {
          if (welcomeOnly && await chatHasLiveMessage(tx, chatNode.memoryId, chatId)) {
            throw new GraphQLError('A message arrived before the welcome could be stored; the welcome was dropped.', { extensions: { code: 'WELCOME_SUPERSEDED' } });
          }
          const msgId = generateId();
          const msgLoc = `${chatId}:messages:${msgNum}-assistant`;
          assistantMsgRef = { id: msgId, loc: msgLoc, memoryId: chatNode.memoryId };
          await tx.node.create({
            data: {
              id: msgId, memoryId: chatNode.memoryId,
              loc: msgLoc,
              name: `${msgNum}-assistant`,
              nodeType: 'record', content: encMsg.content ?? null,
              data: (encMsg.data ?? null) as InputJsonValue,
              seq,
            },
          });
          await onAssistantMessageInTx?.(tx, msgId);
        },
        { inTx },
      );
      // #1061 — the assistant turn is a node write too. Note the deliberate
      // divergence from `createdBy`, which is left NULL just above because the
      // PLATFORM authored the words (cor:dmo:010:01): the usage event still
      // attributes to `ctx`, because usage answers "whose activity caused this
      // row to exist", not "who wrote the prose". The caller's turn caused it.
      nodesUsed(ctx.db, 'write', assistantMsgRef ? [assistantMsgRef] : [], ctx);
      if (assistantMsgRef) onAssistantMessage?.((assistantMsgRef as { id: string }).id);
      chatData = allocatedChatData;

      // Save extracted data to memory's default data node
      // #1717: under the same anchored gate as the turn itself; the write is
      // recorded once it has committed (#1061).
      // #910: in a multi-human host the values are filed per person — the
      // speaker's under `users.<speakerId>`, declared memory-wide ones flat —
      // so one member's answer is never another's prompt variable.
      const hasExtraction = !!data && Object.keys(data).length > 0;
      const hostMemory = hasExtraction
        ? await ctx.db.memory.findUniqueOrThrow({
            where: { id: chatNode.memoryId },
            select: DATA_HOST_MEMORY_SELECT,
          })
        : null;
      const declaredMemoryWide = hostMemory && isMultiHumanChatHost(hostMemory)
        ? await declaredMemoryWideFields(ctx.db, hostMemory)
        : null;
      const fold = (stored: Record<string, unknown> | null, extracted: Record<string, unknown>) =>
        declaredMemoryWide
          ? mergeTurnExtraction(stored, extracted, declaredMemoryWide, ctx.userId ?? null)
          : { ...(stored ?? {}), ...extracted };
      let extractionPersisted = false;
      // #4102 F3 — the extraction transaction's report contract: it resolves to a NodeRef only
      // after its write committed in this transaction (the update path or the create path below), or
      // to null exactly when the fold changed nothing authored — nothing is written then, so an
      // encrypted row is not re-encrypted and a stamp is not cleared. A refusal never resolves to
      // null: it throws (AuthoringAttestationError → reportPartialTurn's #3514 partial-turn error),
      // so `extractionPersisted` (ref !== null) means "a write committed", never "refused" — the
      // distinction routingRefusedReport reports on a later refused leg, whose wire shape rides the
      // Proposed partial-turn rule in cor:cht:020:01 (R1 on #4036) and is unchanged here.
      if (data && hasExtraction) nodesUsed(ctx.db, 'write', await inTx(async (tx): Promise<NodeRef | null> => {
        // #910: two members extract into the same memory from different chats,
        // under different chat locks. Serialize the read-modify-write on the
        // `data` loc so neither turn loses the other's bucket.
        await lockLocForWrite(tx, chatNode.memoryId, 'data');
        const dataNodeWhere = { loc: 'data', memoryId: chatNode.memoryId, deletedAt: null };
        // #1328 — the row lock, not only the loc lock: the check below judges
        // this row, and a writer that takes no loc lock (git sync) can change it.
        const located = await tx.node.findFirst({ where: dataNodeWhere, select: { id: true } });
        if (located) await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${located.id} FOR UPDATE`;
        const dataNode = located ? await tx.node.findFirst({ where: dataNodeWhere }) : null;
        if (dataNode) {
          if (memEncInfo.isEncrypted) translateSessionExpired(memEncInfo.id, () => decryptNodeFields(dataNode, memEncInfo));
          const existingData = (dataNode.data as Record<string, unknown>) ?? {};
          const merged = fold(existingData, data);
          // #1328 — extraction states no task, so it cannot change a `data`
          // node a rule governs. Compared on plaintext: a turn that extracts
          // what is stored changes nothing authored, and needs no claim.
          const authoredChange = authoredContentChanged(diffNodeChanges({ data: existingData }, { data: merged }));
          const stamp = await assertAuthoring(tx, chatNode.memoryId, {
            priorRole: dataNode.role, priorRunnable: dataNode.isRunnable,
            role: dataNode.role, runnable: dataNode.isRunnable, mintHuman: true, authoredChange,
          }, attestedAuthoring(ctx));
          // Nothing changed, so nothing is written. Rewriting would re-encrypt
          // an encrypted row, and fresh ciphertext reads as drift that clears the stamp.
          if (!authoredChange) return null;
          // A stamp is about to go: keep the stamped predecessor in history.
          // Reconciling first means a stamp raw drift already falsified is
          // dropped rather than snapshotted as if it described this content.
          // An unstamped row has no attribution to lose, and keeps the
          // revision-free write extraction has always made.
          let revisioned = false;
          if (dataNode.authorshipKind != null) {
            await ensureCurrentNodeRevisionInTransaction(tx, dataNode.id, { expectedMemoryId: chatNode.memoryId });
            const current = await tx.node.findUniqueOrThrow({ where: { id: dataNode.id } });
            if (current.authorshipKind != null) {
              await createNodeRevision(tx, buildNodeRevisionSnapshot(current, editorFromAuth(ctx), { changes: ['data'] }));
              revisioned = true;
            }
          }
          const encData = encryptNodeFields({ content: null, data: merged }, memEncInfo);
          await tx.node.update({
            where: { id: dataNode.id },
            data: {
              data: (encData.data ?? null) as InputJsonValue,
              updatedBy: ctx.userId ?? null,
              ...(stamp ?? clearNodeAuthorship()),
              ...(revisioned ? { revisionContentHash: revisionStateHashRefreshMarker() } : {}),
            },
          });
          // #1061 — folding extracted data into the memory's `data` node
          // rewrites a real node, so it is its own write.
          return { id: dataNode.id, loc: dataNode.loc, memoryId: dataNode.memoryId };
        } else {
          const encNew = encryptNodeFields({ content: null, data: fold(null, data) }, memEncInfo);
          const dataNodeId = generateId();
          await tx.node.create({
            data: {
              id: dataNodeId, memoryId: chatNode.memoryId,
              loc: 'data', name: 'data', nodeType: 'info',
              createdBy: ctx.userId ?? null, // cor:dmo:010:01 — submitting principal, independent of Worker lineage.
              data: (encNew.data ?? null) as InputJsonValue,
            },
          });
          // #1061 — first extraction into this memory mints the `data` node.
          return { id: dataNodeId, loc: 'data', memoryId: chatNode.memoryId };
        }
      // #3514: the assistant message and counter are already committed above; a refused extraction says so.
      }).catch(reportPartialTurn).then(ref => {
        // null is "no authored change, nothing written", never a refusal — a refusal throws above (#4102 F3).
        extractionPersisted = ref !== null;
        return ref;
      }), ctx);

      // #4036 D1/D6: gather licensed, pinned inputs, decide outside the lock, then apply one CAS batch.
      const origin = { conversationName: chatData.conversationName as string | undefined, stageName: chatData.stageName as string | undefined };
      const currentStageLoc = `conversations:${origin.conversationName}:${origin.stageName}`;
      let script: ChatScript | undefined;
      let rules: ScriptRule[] = [];
      const memoryLayers: MemoryLayerHandle[] = [];
      let agentBag: Record<string, unknown> = {};
      let sysMemUrn = '';
      // #4076/#4043: share main's resolve/deleted/licence lookup BEFORE any pinned script or stage read. #4070: the response passes
      // the request principal so an App-less home re-checks the caller's CURRENT reach in the same lookup.
      const turnMemory = await ctx.db.memory.findUnique({ where: { id: chatNode.memoryId } });
      const turnAgent = turnMemory ? (await resolveChatHomeAgent(ctx.db, turnMemory, ctx, chatNode.id)).agent as { systemMemoryId?: string | null } | null : null;
      const sysMemId = turnAgent?.systemMemoryId;
      if (sysMemId) script = await loadChatScript(ctx.db, sysMemId, (chatData.startedWithRevision as string | null) ?? null);
      const stageOrder = script ? await conversationStageOrder(script, origin.conversationName ?? null) : null;
      if (stageOrder === null && toolResponse.next_stage && toolResponse.goal_reached !== true) {
        // #4077: keep main's unreadable-list diagnostic when next_stage is actually judged (the completion flag wins).
        console.warn(JSON.stringify({
          event: 'chat_stage_list_unreadable', chatId, conversationName: chatData.conversationName ?? null,
          note: 'next_stage cannot be checked against the conversation stages; the name is rejected',
        }));
      }
      if (script && sysMemId && (!toolResponse.next_stage || toolResponse.goal_reached === true)) {
        if (await script.node(currentStageLoc)) {
          rules = await script.outgoingRules(currentStageLoc);
          agentBag = { config: await script.agentConfig() };
          sysMemUrn = (await ctx.db.memory.findUnique({ where: { id: sysMemId }, select: { urn: true } }))?.urn ?? sysMemId;
          const turnPersonId = ctx.userId ?? null;
          memoryLayers.push(await script.conditionLayerA('edge-memory', currentStageLoc, turnPersonId));
          if (chatNode.memoryId !== sysMemId || script.pinned) memoryLayers.push(await buildPrismaMemoryLayer(
            ctx.db, 'user-memory', chatNode.memoryId, currentStageLoc, turnPersonId,
          ));
        }
      }
      let fallback: { name: string; stageOrder: string[] } | null = null;
      if (script && toolResponse.goal_reached === true) {
        const picked = pickFallbackConversation(await script.nodesByPrefix('conversations:'));
        const order = (picked?.data as Record<string, unknown> | undefined)?.stageOrder;
        if (picked && Array.isArray(order)) fallback = { name: picked.loc.split(':')[1], stageOrder: order.filter((s): s is string => typeof s === 'string') };
      }
      const routing = await decideChatRouting({
        origin, goalStack: getGoalStack(chatData), fallback, nextStage: toolResponse.next_stage, stageOrder, goalReached: toolResponse.goal_reached, rules,
        node: loc => script ? script.node(loc) : Promise.resolve(null),
        evaluate: async edge => {
          if (edge.condition == null) return true;
          const evaluated = await evaluateEdgeCondition({
            condition: edge.condition,
            edge: { id: edge.id, sourceNodeUrn: formatUrn('node', `${sysMemUrn}:${currentStageLoc}`) },
            memoryLayers, chat: { message_count: messageCount, conversation_name: origin.conversationName, stage: origin.stageName },
            agent: agentBag, messageData: data ?? undefined,
          });
          if (!evaluated.ok) {
            console.error('[edge-conditions] evaluation failed', { edgeId: edge.id, code: evaluated.error.code, message: evaluated.error.message, detail: evaluated.error.detail });
            const userMsg = userMessageFor(evaluated.error);
            throw new GraphQLError(userMsg.text, { extensions: {
              code: 'EDGE_CONDITION_FAILED', reason: evaluated.error.code, messageId: userMsg.id, detail: evaluated.error.detail,
              partialTurn: routingRefusedReport(extractionPersisted),
            } });
          }
          return evaluated.fired;
        },
      });
      let routingResult = routing.result;
      await updateChatRootData(ctx.db, chatRef, memEncInfo, fresh => {
        const next: Record<string, unknown> = { ...fresh, lastMessageAt: new Date().toISOString() };
        routingResult = applyChatRoutingDecision(next, routing);
        // Non-routing bookkeeping survives a stale-origin decision (R3).
        if (onTrack === false) {
          next.lastOffTrackReason = offTrackReason ?? 'unspecified';
          next.lastOffTrackAt = new Date().toISOString();
        }
        return next;
      }, { inTx });

      return {
        displayMessage: message,
        ...routingResult,
        chatEnded: false,
        onTrack: onTrack ?? true,
        offTrackReason: offTrackReason ?? null,
      };
    },

    saveChatSummary: async (
      _: unknown,
      { chatId, summary }: { chatId: string; summary: string },
      ctx: Context,
    ) => {
      requireRole(ctx, 'READER');

      // #829: narrow to chats this caller is entitled to BEFORE picking one.
      // `loc` is unique per memory, so an attacker who learns a chat id could
      // plant a node at that loc; filtering by entitlement first means it can
      // neither be picked nor block the read. The site's own gate still runs.
      const chatNode = pickChatNode(
        await ctx.db.node.findMany({
          where: await chatLocFilter(ctx.db, chatId, ctx),
          // Oldest wins — a planted duplicate is always newer (#829).
          orderBy: { createdAt: 'asc' as const },
          take: 2,
        }),
        chatId,
      );
      if (!chatNode) throw chatNotFoundError();
      // #1717: a chat has no ACL of its own (cor:acl:030:01) — writing it is
      // writing its host memory, so it takes CURRENT write access there. The
      // lookup's author and memory-creator arms only narrow candidates; they
      // outlive membership, so they must never be the grant.
      await requireChatHostWrite(ctx, chatNode.memoryId);
      const inTx = await chatWriteTx(ctx, chatNode.memoryId);

      const memEncInfo = await getMemoryEncryptionInfo(ctx.db, chatNode.memoryId);
      const chatRef = { id: chatNode.id, memoryId: chatNode.memoryId, loc: chatNode.loc };

      const encSummary = encryptNodeFields({ content: summary, data: null }, memEncInfo);
      // #664/#752: summary lands under `${chatId}:messages` — lock the ancestor
      // path across the insert (see the message creates above).
      // #919: a summary does NOT consume a message number, but it is named and
      // ordered from the counter, so it reads it under the same lock — against
      // a value no in-flight turn can still change out from under it.
      // #1061 — minted under the lock, recorded after it releases.
      let summaryRef: { id: string; loc: string; memoryId: string } | null = null;
      await withChatRootLock(ctx.db, chatRef, memEncInfo, async ({ tx, counter }) => {
        const messageCount = counter.messageCount;
        const summaryName = `${String(messageCount).padStart(3, '0')}a-summary`;
        const summaryId = generateId();
        const summaryLoc = `${chatId}:messages:${summaryName}`;
        summaryRef = { id: summaryId, loc: summaryLoc, memoryId: chatNode.memoryId };
        await tx.node.create({
          data: {
            id: summaryId, memoryId: chatNode.memoryId,
            loc: summaryLoc, name: summaryName,
            nodeType: 'abstract', content: encSummary.content ?? null, seq: messageCount + 1,
            tags: ['summary'],
            createdBy: ctx.userId ?? null, // Supplied summary: attribute its submitter, not the chat creator.
          },
        });
        // No chat-root write: the summary is not a message.
        return { value: undefined };
      }, { inTx });
      // A summary is not a message, but it IS a node — so it is a write.
      nodesUsed(ctx.db, 'write', summaryRef ? [summaryRef] : [], ctx);

      return true;
    },

    // ── Agent AI config (org ADMIN) ─────────────────────────────────

    updateChatTitle: async (
      _: unknown,
      { chatId, title }: { chatId: string; title: string },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      // #829: narrow to chats this caller is entitled to BEFORE picking one.
      // `loc` is unique per memory, so an attacker who learns a chat id could
      // plant a node at that loc; filtering by entitlement first means it can
      // neither be picked nor block the read. The site's own gate still runs.
      const chatNode = pickChatNode(
        await ctx.db.node.findMany({
          where: await chatLocFilter(ctx.db, chatId, ctx),
          // Oldest wins — a planted duplicate is always newer (#829).
          orderBy: { createdAt: 'asc' as const },
          take: 2,
        }),
        chatId,
      );
      if (!chatNode) throw chatNotFoundError();
      // #1717: a chat has no ACL of its own (cor:acl:030:01) — writing it is
      // writing its host memory, so it takes CURRENT write access there. The
      // lookup's author and memory-creator arms only narrow candidates; they
      // outlive membership, so they must never be the grant.
      await requireChatHostWrite(ctx, chatNode.memoryId);
      // #1991: provenance is not authority; the shared gate re-runs in tx.
      const inTx = await chatWriteTx(ctx, chatNode.memoryId);
      const memEncInfo = await getMemoryEncryptionInfo(ctx.db, chatNode.memoryId);
      // #3501/0208: no-op is checked under the same root lock, before any maintenance.
      await inTx(async tx => {
        await lockPathForCreateUnder(tx, chatNode.memoryId, `${chatNode.loc}:messages`);
        await tx.$queryRaw`SELECT id FROM nodes WHERE id=${chatNode.id} FOR UPDATE`;
        const locked = await tx.node.findUniqueOrThrow({ where: { id: chatNode.id } });
        if (locked.memoryId !== chatNode.memoryId || locked.loc !== chatNode.loc) throw new GraphQLError('Chat authority changed.', { extensions: { code: 'CHAT_AUTHORITY_SCOPE_CHANGED' } });
        const plain = translateSessionExpired(memEncInfo.id, () => decryptNodeFields({ data: locked.data }, memEncInfo)).data as Record<string, unknown> | null;
        if (plain?.title === title.trim()) return;
        await withChatRootLock(ctx.db, chatNode, memEncInfo, async ({ chatData }) => {
          // Only trusted portal identity mints HUMAN; governed token/run/App writes refuse.
          const stamp = await assertAuthoring(tx, chatNode.memoryId, {
            priorRole: locked.role, priorRunnable: locked.isRunnable,
            role: locked.role, runnable: locked.isRunnable, mintHuman: true, authoredChange: true,
          }, authoringFromRequest(ctx));
          return { chatData: { ...chatData, title: title.trim() }, value: undefined,
            persist: async (_tx, stored) => {
              await ensureCurrentNodeRevisionInTransaction(tx, chatNode.id, { expectedMemoryId: chatNode.memoryId });
              const current = await tx.node.findUniqueOrThrow({ where: { id: chatNode.id } });
              await createNodeRevision(tx, buildNodeRevisionSnapshot(current, editorFromAuth(ctx), { changes: ['data'] }));
              await tx.node.update({ where: { id: chatNode.id }, data: {
                data: stored, revisionContentHash: revisionStateHashRefreshMarker(),
                ...clearNodeAuthorship(), ...stamp,
              } });
            },
          };
        }, { inTx: fn => fn(tx) });
      });
      return true;
    },

    deleteChat: async (_: unknown, { chatId }: { chatId: string }, ctx: Context) => {
      if (!ctx.userId) throw unauthenticatedError();
      // #829: narrow to chats this caller is entitled to BEFORE picking one.
      // `loc` is unique per memory, so an attacker who learns a chat id could
      // plant a node at that loc; filtering by entitlement first means it can
      // neither be picked nor block the read. The site's own gate still runs.
      const chatNode = pickChatNode(
        await ctx.db.node.findMany({
          where: await chatLocFilter(ctx.db, chatId, ctx),
          // Oldest wins — a planted duplicate is always newer (#829).
          orderBy: { createdAt: 'asc' as const },
          take: 2,
        }),
        chatId,
      );
      if (!chatNode) throw chatNotFoundError();
      // #1717: a chat has no ACL of its own (cor:acl:030:01) — writing it is
      // writing its host memory, so it takes CURRENT write access there. The
      // lookup's author and memory-creator arms only narrow candidates; they
      // outlive membership, so they must never be the grant.
      await requireChatHostWrite(ctx, chatNode.memoryId);
      // #1991: provenance is not authority; the shared gate re-runs in tx.
      const inTx = await chatWriteTx(ctx, chatNode.memoryId);
      // Soft-delete the chat node and its messages.
      // #1717 — bounded to the chat itself: the root and its `:messages`
      // subtree, never every row under the root's loc (that took other
      // users' nodes with it). The prefix is re-checked in JS because a Prisma
      // `startsWith` is an unescaped LIKE; the batch gate then refuses any
      // comment, governed or protected row in scope.
      const messages = `${chatNode.loc}:messages`;
      await inTx(async (tx) => {
        const rows = (await tx.node.findMany({
          where: {
            memoryId: chatNode.memoryId,
            deletedAt: null,
            OR: [
              { id: chatNode.id },
              { loc: messages },
              { loc: { startsWith: `${messages}:` } },
            ],
          },
          select: { id: true, loc: true, role: true, isRunnable: true },
        })).filter((n) => n.id === chatNode.id || n.loc === messages || n.loc.startsWith(`${messages}:`));
        const scope = rows.map((n) => n.id);
        // #1641 — a chat root is never a question or a log (chatLocFilter), but
        // the subtree it takes may hold a log beneath it; withdrawn, never
        // deleted. Checked before the general governed-kind gate below, which
        // also refuses it, so the caller gets the specific reason.
        await refuseQuestionFamily(tx, scope, 'deleteChat');
        await assertBatchMutable(tx, [chatNode.memoryId], rows, 'delete the chat holding');

        await tx.node.updateMany({
          where: { id: { in: scope }, deletedAt: null },
          data: { deletedAt: new Date(), deletedBy: ctx.userId },
        });
      });
      return true;
    },

    // ── App management (org ADMIN) ──────────────────────────────────

};
