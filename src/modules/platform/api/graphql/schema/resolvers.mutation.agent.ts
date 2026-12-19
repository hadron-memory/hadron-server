import { validateChatLimitSettings } from '../../../lib/chatTurnLimits.js';
// agentMutations — extracted from resolvers.ts Mutation (split step 2). No behavior change.
import { collectInstallGrantReport, withLicenceInstallGrantRequests } from '../../../lib/grants/installRequests.js';
import { softDeleteMemoryAssets } from '../../../../core/lib/asset/memoryDelete.js';
import { assertHoldsNoSpec } from '../../../../core/lib/specPlacement.js';
import { requireOwnerHeadroom } from '../../../../auth/lib/ownerLimits/gate.js';
import { endHeldGrants } from '../../../lib/grants/departure.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { refuseLegacyBaseUrl, requireEndpointFor, requireKeyFor, validateApiStyle, validateEndpoint } from '../../../lib/aiEndpoint.js';
import { testAiServiceConfig, type AiConfigTestOverride } from '../../../controller/operations/testAiServiceConfig.js';
import { isAiConfigUrnRef } from '../../../lib/entityRef/aiConfigRef.js';
import { assertAgentPublicAllowed } from '../../../lib/agentPublicCongruence.js';

/**
 * Raised by the publication path when the agent's knowledge-link set changed
 * between the pre-lock snapshot and the post-lock re-scan (#1364). Internal to
 * this module: it never reaches a client, it only triggers the retry.
 */
class AgentLinkSetChangedError extends Error {
  constructor() {
    super('agent link set changed during publication');
    this.name = 'AgentLinkSetChangedError';
  }
}
import {
  assertSystemMemoryOwner,
  assertNotInstallMemory,
  assertNotAgentHolding,
  repairAgentSystemMemoryOwner,
} from '../../../lib/agentSystemMemory.js';
import {
  AiServiceConfigNotFoundError,
  DuplicateAiServiceConfigNameError,
  DEFAULT_AI_CONFIG_NAME,
  apiKeyWriteFields,
  apiKeyPreviewOf,
  lockAiServiceConfig,
  validateAiConfigName,
  validateProviderAndParams,
  validateParamRanges,
  type AiConfigOwnerType,
} from '../../../lib/aiConfig.js';
import {
  publishAgentImport,
  SelfImportError,
  MultiLevelImportError,
  MissingGrantError,
  PositionConflictError,
} from '../../../controller/operations/publishAgentImport.js';
import { assertMaySubscribeOrgToPublicAgent } from '../../../controller/operations/subscribeOrgToPublicAgent.js';
import { ensureAgentOrgGrant } from '../../../controller/operations/ensureAgentOrgGrant.js';
import { endGrantsOfAgentsNoLongerInstalled, liveAppsWhereInstalled } from '../../../lib/grants/agentInstallDeparture.js';
import { removeAgentImport } from '../../../controller/operations/removeAgentImport.js';
import { retryOnDeadlock } from '../../../../../shared/lib/serializableRetry.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { writeAgentBase } from '../../../lib/agentBase.js';
import { AgentNotFoundError, AmbiguousLegacyUrnError, NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { absentAsWorkerRefusal, assertNoWorkerSessionAgentManagement, refuseRefusedSessionBinding } from '../../../lib/auth/agentManagementWorkerSession.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { resolveNodeRefForCaller } from '../../../../core/api/graphql/schema/resolvers.nodeRefAccess.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { MemoryNotFoundError } from '../../../../core/lib/asset/gate.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { deriveSlugFromName } from '../../../../../shared/lib/urn.js';
import { derivedSlugBase, isUrnUniqueViolationOf, nextFreeDerivedSlug, retryDerivedSlugRace } from '../../../../core/lib/derivedSlug.js';
import { agentTakenAmong } from '../../../lib/derivedSlugProbes.js';
import { assertStorableText } from '../../../../../shared/lib/unstorableTextInput.js';
import { normalizeHandleOrNull } from '../../../../auth/lib/userHandle.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { seedAgentSkeleton } from '../../../lib/agentSkeleton.js';
import { isLifecycleActive } from '@hadron-memory/access-control';
import { GraphQLError } from 'graphql';
import { assertNoReservedJsonKey } from '../../../../../shared/lib/jsonKeyReserved.js';
import { type InputJsonValue } from '../../../../../generated/prisma/runtime/library.js';
import {
  Prisma,
  type AgentVisibility,
} from '../../../../../generated/prisma/index.js';
import {
  type Context,
  requireOrgRole,
  requireAgentAccess,
  requireReadableAgent,
  resolveRequiredUserRef,
  getAccessibleMemoryIds,
  requireMemoryWriteAccess,
  AGENT_INCLUDE,
  suppliedSlug,
  assertNameNotBlank,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveReadableAgentRef } from '../../../lib/auth/readableAgentRef.js';
import { resolveReadableAgentRefArg } from './resolvers.helpers.agentInstall.js';
import {
  toGqlAiServiceConfig, rethrowAiConfigTyped, assertAiConfigAppOwnerInstalled, lockAiConfigAppOwnerInstalled,
  aiConfigOwnerOf, requireAiConfigOwnerAdmin, readAiServiceConfigByUrn,
} from './resolvers.helpers.aiConfig.js';
import { recordUrnRename } from '../../../../core/lib/urnAlias.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { liveTxContext, withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { lockAuthorityAnchors, type AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { backfillMemoryEmbeddings } from '../../../../core/services/embedding/enqueue.js';
import { assertNoLiveAgentReferences } from '../../../lib/agentLiveReferences.js';
import { MEMORY_REMOVAL_OPS, assertMemoryMayBeRemoved, reclaimTombstonedMemory } from '../../../../core/lib/memoryRemoval.js';
import { PendingEdgeCountRepairs } from '../../../../core/lib/pendingEdgePromotion.js';
import { deleteAgentTombstone } from '../../../lib/agentTombstone.js';
import { DEFAULT_MEMBER_ROLES, normalizeMemberRoles } from '../../../lib/memberRoles.js';

/**
 * #928/#929 review: persona role is trimmed, and a blank-after-trim
 * value is NULL (absent on create, clear on update). undefined passes through
 * (omitted arg = no change on update).
 */
const normalizePersonaField = (v: string | null | undefined): string | null | undefined => {
  if (v === undefined || v === null) return v;
  const trimmed = v.trim();
  return trimmed === '' ? null : trimmed;
};

/**
 * #935: a live Agent already holds the derived URN. Typed (rather than the
 * former bare `Error`) so API callers get a stable code instead of
 * INTERNAL_SERVER_ERROR.
 */
export class AgentUrnTakenError extends GraphQLError {
  constructor(urn: string, message?: string) {
    super(message ?? `An agent with URN "${urn}" already exists`, {
      extensions: { code: 'AGENT_URN_TAKEN', urn },
    });
  }
}

/** #5427: the one refusal for a rename onto a taken slug. The same text whoever holds it (a live Agent, a deleted one, a memory). */
const agentRenameTaken = (urn: string) => new AgentUrnTakenError(urn, `URN "${urn}" is already taken`);

/**
 * #5427 (cor:urn:030:01): refuse a rename whose target is held, before anything is written. `agents.urn` is a global unique
 * that a soft-deleted row still occupies, so the update below would otherwise fail with P2002 and surface as an internal
 * error. When the system memory sits on the derived `<urn>-system` address (the one `syncSystemMemoryUrn` moves with the
 * Agent), a memory holding the new address is a refusal too, so the Agent is never renamed ahead of a failed system move.
 */
async function assertRenameTargetFree(
  tx: Prisma.TransactionClient,
  a: { agentId: string; ownUrn: string; newUrn: string; systemMemoryId: string | null },
): Promise<void> {
  if (await tx.agent.findFirst({ where: { urn: a.newUrn, id: { not: a.agentId } }, select: { id: true } })) throw agentRenameTaken(a.newUrn);
  if (!a.systemMemoryId) return;
  const sys = await tx.memory.findUnique({ where: { id: a.systemMemoryId }, select: { urn: true } });
  if (sys?.urn !== `${a.ownUrn}-system`) return; // an author-chosen system address never moves with the Agent
  if (await tx.memory.findFirst({ where: { urn: `${a.newUrn}-system`, id: { not: a.systemMemoryId } }, select: { id: true } })) throw agentRenameTaken(a.newUrn);
}

/**
 * Owner-resolved inputs for {@link createAgentCore}: exactly one of
 * `organizationId` / `ownerUserId` is set (spec 047 XOR), and `namespace` is
 * the matching URN owner atom (org URN or the user's bare handle). The caller
 * is responsible for AUTHORIZATION — the core only creates.
 */
export interface CreateAgentCoreInput {
  organizationId: string | null;
  ownerUserId: string | null;
  namespace: string;
  name: string;
  /** #5203 S1: a slug the caller supplied; validated, never derived. Omitted or null: derived from the name. */
  slug?: string | null;
  description?: string;
  systemMemoryId?: string;
  /** #4140: the caller's own reference to `systemMemoryId`, the only thing a not-found names. */
  systemMemoryRef?: string;
  visibility?: string;
  type?: 'ASSISTANT' | 'CHATBOT';
  surfaces?: string[];
  personaRole?: string | null;
  /** #2138 §3.5: false = every worker cast from this Agent counts as having a task. Default true. */
  usesTasks?: boolean | null;
  /** #2162 (cor:agt:050:27): reset a worker's context when its task ends. Default false; null means the default. */
  resetContextAfterTask?: boolean | null;
  /** #5902 (cor:agt:050:09): the "edit any task" setting. Default false; null means the default. */
  mayEditAnyTask?: boolean | null;
  /** #4224 (S3 of #4229): how long this Agent's workers run. Default LONG_LIVED; null means the default. */
  lifecycle?: 'LONG_LIVED' | 'SHORT_LIVED' | null;
  /** #4225 (S4b of #4229): the context cap in tokens; omitted or null is no cap. */
  contextCap?: number | null;
  /** The open-task limit (Agent.openTaskLimit): omitted or null is 1. */
  openTaskLimit?: number | null;
  /** #6113: the waiting-task weight, a decimal from 0.1 to 1 (at most two places): omitted or null is 1. */
  waitingTaskWeight?: number | null;
  /** #2171 (R211): omitted/null = the default, owner and member. */
  memberRoles?: string[] | null;
}

/**
 * The authorization-free core of createAgent: URN compose + reclaim, type/
 * visibility defaults, and the one transaction that provisions the system
 * memory alongside the Agent row. (Extracted for #935; the Worker re-cut of
 * #974 removed its persona-minting caller, so createAgent is its one caller
 * again.) The persona role (cor:agt:020:01) is normalized here
 * (blank-after-trim ⇒ NULL); the named
 * identity lives on the Worker entity, never here.
 */
/** The columns {@link assertPromotableSystemMemory} decides on. */
const PROMOTION_TARGET_SELECT = {
  id: true, organizationId: true, ownerUserId: true, deletedAt: true,
  appId: true, installOfAgentId: true, isInstallMemory: true,
  userMemoryOfAgentId: true, sharedMemoryOfAgentId: true, userId: true, class: true,
} as const;

type PromotionTarget = {
  id: string;
  class: string;
  deletedAt: Date | null;
  appId: string | null;
  installOfAgentId: string | null;
  isInstallMemory: boolean;
  userMemoryOfAgentId: string | null;
  sharedMemoryOfAgentId: string | null;
};

/**
 * #6337: the refusal when the memory a promotion names is already another Agent's system memory, ONE text and one code
 * for the three doors that raise it (createAgent, updateAgent's first attach, and its locked re-check). A plain `Error`
 * is a fault (`INTERNAL_SERVER_ERROR`, cor:api:260:01); this is a refusal of the caller's own input. It is raised AFTER
 * the readable gate and the owner check, so it never tells a non-reader that a memory exists.
 */
function systemMemoryClaimedError(): GraphQLError {
  return new GraphQLError('This memory is already the system memory of another agent', {
    extensions: { code: 'BAD_USER_INPUT' },
  });
}

/**
 * The TARGET half of every promotion door (createAgent's `systemMemoryId`,
 * updateAgent's first attach and its locked re-check), shared so they cannot
 * drift. The org role the caller holds says nothing about this one memory:
 * promotion turns it into a definition the caller then reads, so
 *
 * 1. the caller must read it. Missing, deleted and unreadable answer one
 *    `MEMORY_NOT_FOUND`, byte for byte (cor:api:140:03), and come FIRST, so
 *    nothing below tells a non-reader the id exists;
 *    A platform ADMIN gets an explicit accessible set (live, non-identity-
 *    scoped rows) and is admitted for those by design; only the operator
 *    conversion principal answers `null`, and it never reaches these doors;
 * 2. (checked last, after 3-5) the caller must WRITE it (the shared `requireMemoryWriteAccess`):
 *    promotion rewrites the memory's class, name and audience, so a reader
 *    must not do it (private#24 §10 P2-1: a group reader who is an org ADMIN
 *    became a writer and opened the group to the org). A reader who cannot
 *    write gets that gate's own refusal, which says nothing they can't see;
 * 3. it is not a `group` memory, even for its owner or a writer: its audience
 *    is its MemoryMember rows (cor:acl:010:01), which a system memory drops,
 *    so the promotion would lock the owner out and widen the audience;
 * 3b. it is not a `private` or `personal` memory (#4216, cor:dmo:050:01);
 * 4. it is not an App's install memory ({@link assertNotInstallMemory});
 * 5. it is not a memory an Agent holds for a person or an App
 *    ({@link assertNotAgentHolding}), even when its owner asks;
 * 6. (after the write gate, #6228) it holds no live spec: an Agent's memory holds none. Both deciding
 *    transactions hold the memory row FOR UPDATE here, so a node writer's spec is either seen or refused.
 *
 * Owner congruence and the already-claimed check stay at the call sites.
 */
async function assertPromotableSystemMemory(ctx: Context, target: PromotionTarget | null, callerRef: string): Promise<void> {
  const notFound = () => promotionTargetNotFound(callerRef);
  if (!target || target.deletedAt) throw notFound();
  const readable = await getAccessibleMemoryIds(ctx, target.id);
  if (!readable.includes(target.id)) throw notFound();
  // The refusals below reach only a reader, so their order discloses nothing;
  // the specific ones come before the write gate so a reader learns why.
  if (target.class === 'group') {
    throw new GraphQLError("A group memory cannot become an Agent's system memory: its members would lose it.", {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  // #4216 (ruled option A, cor:dmo:050:01): a private or personal memory is
  // strict-owner by class (cor:dmo:060:01) and carries `user_id`; a system
  // memory is readable through every App that installs the Agent and must not.
  // Promotion would set visibility NULL under a set `user_id` and break
  // chk_personal_visibility_user (INTERNAL), so it is refused, whoever owns the
  // Agent. After the readable check, so a non-reader learns nothing of its class.
  if (target.class === 'private' || target.class === 'personal') {
    throw new GraphQLError(
      `A ${target.class} memory cannot become an Agent's system memory: it belongs to one person.`,
      { extensions: { code: 'BAD_USER_INPUT' } },
    );
  }
  assertNotInstallMemory(target);
  assertNotAgentHolding(target);
  await requireMemoryWriteAccess(ctx, target.id);
  await assertHoldsNoSpec(ctx.db, target.id);
}

/** The owner columns a promotion target's authority anchors derive from. */
type PromotionOwner = { organizationId: string | null; ownerUserId: string | null; userId: string | null };

/**
 * The advisory anchors a writer that can REVOKE the caller's read of `target`
 * takes exclusively before it commits (`withAuthorizedMemoryTx`: the memory,
 * its owning org and users, and the affected user, e.g. `removeMemoryMember`).
 * A promotion takes them SHARED as the first locks of its deciding
 * transaction, then decides readability on that transaction, so a revocation
 * either commits before the decision (and is seen) or waits for the promotion
 * to commit. Without the fence, a member removed between the read decision and
 * the promotion write regained the memory as a definition.
 */
function promotionTargetAnchors(ctx: Context, memoryId: string, owner: PromotionOwner): AuthorityAnchor[] {
  return [
    { kind: 'memory', id: memoryId },
    ...(owner.organizationId ? [{ kind: 'org' as const, id: owner.organizationId }] : []),
    ...(owner.ownerUserId ? [{ kind: 'user' as const, id: owner.ownerUserId }] : []),
    ...(owner.userId ? [{ kind: 'user' as const, id: owner.userId }] : []),
    ...(ctx.userId ? [{ kind: 'user' as const, id: ctx.userId }] : []),
  ];
}

/**
 * The promotion target's owner moved between the snapshot its anchors were
 * derived from and the locked read. Never surfaces: the deciding transaction
 * is retried with anchors derived from the current owner (private#25 LOCAL
 * P2: a plain "ownership changed" error, thrown before the read decision,
 * told a non-reader that the id exists).
 */
class PromotionOwnerDriftError extends Error {
  constructor() {
    super('promotion target owner changed before its anchors were held');
    this.name = 'PromotionOwnerDriftError';
  }
}

/** Attempts at deciding a promotion under anchors that match the target's current owner. */
const MAX_PROMOTION_OWNER_ATTEMPTS = 3;

/**
 * #4140 (LOCAL F1): a ref that names no single memory is a miss. An ambiguous legacy alias is thrown before
 * the caller's readability is known, so letting it escape would tell a caller who can read neither claimant
 * "live aliases exist" where a missing ref answers the uniform refusal. Only these two typed outcomes are
 * folded; a malformed relative URN and real faults keep propagating.
 */
function isUnresolvedTarget(e: unknown): boolean {
  return e instanceof MemoryNotFoundError || e instanceof AmbiguousLegacyUrnError;
}

/** The one refusal a promotion target the caller can't read answers with (cor:api:140:03). */
function promotionTargetNotFound(callerRef: string): MemoryNotFoundError {
  // #4140 (cor:api:140:03): ONE answer for every not-found a promotion door can produce (resolver miss,
  // deleted, unreadable, drift-exhaustion), naming only the caller's own reference, never a resolved id.
  return new MemoryNotFoundError(callerRef);
}

/**
 * The owner columns a promotion's anchors derive from, read fresh. `null`
 * (missing) is decided by the deciding transaction, which refuses it with the
 * uniform not-found.
 */
async function observePromotionOwner(db: Context['db'], memoryId: string): Promise<PromotionOwner | null> {
  return db.memory.findUnique({
    where: { id: memoryId },
    select: { organizationId: true, ownerUserId: true, userId: true },
  });
}

/**
 * Under the anchors from {@link promotionTargetAnchors}: the target must still
 * have the owner the anchors were derived from (a transfer that won the race
 * moved its revokers onto other anchors), and readability is decided with a
 * context bound to `tx`. A moved owner throws {@link PromotionOwnerDriftError},
 * which the caller retries under fresh anchors and, once its attempts run
 * out, answers with the uniform not-found: nothing about the target is
 * revealed before a read decision made under its current owner's anchors.
 */
async function fencedPromotionCtx(
  ctx: Context,
  tx: Prisma.TransactionClient,
  observed: PromotionOwner,
  locked: PromotionOwner | null,
): Promise<Context> {
  if (locked && (locked.organizationId !== observed.organizationId
    || locked.ownerUserId !== observed.ownerUserId || locked.userId !== observed.userId)) {
    throw new PromotionOwnerDriftError();
  }
  return liveTxContext(ctx, tx);
}

export async function createAgentCore(ctx: Context, input: CreateAgentCoreInput) {
  const {
    organizationId: resolvedOrgId,
    ownerUserId,
    namespace,
    name,
    description,
    systemMemoryId,
    systemMemoryRef,
    visibility,
    type,
    surfaces,
  } = input;
  // #929 review: normalize persona dressing inputs before anything touches
  // them.
  const personaRoleNorm = normalizePersonaField(input.personaRole);
  // #2171: validated before anything is written.
  const memberRolesNorm = input.memberRoles == null ? [...DEFAULT_MEMBER_ROLES] : normalizeMemberRoles(input.memberRoles);
  // #574: slugify the display name — a raw name would persist a
  // case-sensitive / space-bearing URN (and the system memory URN derives
  // from this one, so it inherits the clean slug).
  // #5203 S1: a supplied slug skips the name-derived check, so the name's own storability is judged here, typed, before any write.
  assertStorableText({ name });
  const supplied = input.slug != null;
  if (!supplied) assertNameNotBlank(name, 'Agent');
  // #5203 S3: a slug DERIVED from the name never refuses the create (hrn:node:hadronmemory.com:specs:cor:urn:010:01).
  // It skips a reserved word, an Agent row holding the URN (live or deleted) and, when the system memory is
  // auto-provisioned, any memory holding `<urn>-system` (as `urn` or `legacyUrn`). Not reclaiming a deleted holder (it
  // stays restorable) is the #5203 gate's choice (section 3), not spec text. A SUPPLIED slug keeps today's answers below.
  // #5300: the probe is one query per table per batch of candidates, and the create runs again with a fresh slug when
  // it loses the race for a derived one (retryDerivedSlugRace around the transaction below).
  const mintAgentUrn = async () => `${namespace}:${await nextFreeDerivedSlug(
    derivedSlugBase(name), agentTakenAmong(ctx.db, namespace, { systemMemory: !systemMemoryId }))}`;
  let agentUrn = supplied ? `${namespace}:${suppliedSlug(input.slug!)}` : '';
  // Check for existing agent with the same URN (a supplied slug only: a derived one is minted free in the retry below). A tombstone
  // is reclaimed — worker-name permanence lives on Worker rows (cor:agt:020:02), never on
  // agent tombstones (the #974 re-cut removed the persona-reservation branch
  // here; a Worker's agent FK is Restrict, so a casting's agent can't be a
  // hard-deletable tombstone anyway).
  const existing = supplied ? await ctx.db.agent.findUnique({ where: { urn: agentUrn } }) : null;
  if (existing) {
    if (existing.deletedAt) {
      // A retained install memory still needs this identity to enforce its org-text audience, and a Worker casting's
      // history keeps it reserved: the URN slot is genuinely occupied, so refuse typed, don't 500. #5839: the purge
      // applies the same two protections through the same function.
      const reclaimed = await deleteAgentTombstone(ctx.db, existing.id);
      if (reclaimed === 'worker_casting') {
        throw new AgentUrnTakenError(
          agentUrn,
          `URN "${agentUrn}" belongs to a deleted agent that still has Worker castings — their history keeps it reserved.`,
        );
      }
      if (reclaimed === 'install_memory') {
        throw new AgentUrnTakenError(agentUrn, `URN "${agentUrn}" belongs to a deleted agent whose retained install memories keep it reserved.`);
      }
    } else {
      throw new AgentUrnTakenError(agentUrn);
    }
  }
  // Defaults: CHATBOT when systemMemoryId is set (wizard flow), otherwise ASSISTANT.
  const inferredType = type ?? (systemMemoryId ? 'CHATBOT' : 'ASSISTANT');
  const defaultSurfaces = inferredType === 'CHATBOT' ? ['api'] : ['mcp'];
  const agentVisibility = (visibility as AgentVisibility) ?? 'PERSONAL';
  // spec 047: a user-owned agent is owner-only in v1 (no sharing / no
  // cross-install). Forbid a non-PERSONAL visibility so it can never become
  // PUBLIC (which the install gate would let a foreign org install, exposing
  // the agent's user-owned memories to that App's members).
  if (ownerUserId !== null && agentVisibility !== 'PERSONAL') {
    throw new GraphQLError('A personal (user-owned) agent must be PERSONAL — sharing a user-owned agent is not supported yet.', { extensions: { code: 'BAD_USER_INPUT' } });
  }

  // Every agent owns a system memory (cor:dmo:050:01 — the Agent carries a
  // pointer to its own class='system' memory). Two entry points:
  //   1. systemMemoryId supplied (wizard flow) → promote that existing
  //      memory to class='system'.
  //   2. no systemMemoryId → auto-provision a fresh class='system' memory.
  // This applies regardless of the legacy ASSISTANT/CHATBOT type, which is
  // not load-bearing (cor:dmo:050:01 "what invalidates this spec").
  // The memory-provision + agent-create run in one transaction so a
  // failure never leaves a dangling system memory or an ownerless agent.
  //
  // 035-visibility-enum-cleanup: a system memory is marked by `class` (not
  // the dropped `type` column) and its `visibility` is always NULL
  // (chk_memory_visibility_class forbids a non-null visibility on
  // class='system'); agent visibility does not sync onto it.
  // A promotion decides under anchors derived from this owner snapshot; when
  // the owner moved before they were held, the whole transaction is retried
  // with a fresh snapshot (PromotionOwnerDriftError never surfaces).
  let createdAgent!: Awaited<ReturnType<typeof createAgentTx>>;
  // #6474: a reclaimed system-memory tombstone takes the pending rows aimed at its nodes; their source memories are
  // reconciled after the commit. Shared by every retry: a memory collected by a rolled-back attempt reconciles harmlessly.
  const pendingEdgeRepairs = new PendingEdgeCountRepairs();
  // #4218: the one name a promotion's not-found carries: the caller's own ref, else the id they passed.
  const promotionTargetName: string | undefined = systemMemoryRef ?? systemMemoryId;
  // #5300: on a derived slug, a lost race (the winner's Agent or system memory holds the URN, seen as a unique
  // violation or by the system-memory pre-check) runs the whole transaction again under the next free slug. A
  // supplied slug is never retried and keeps AGENT_URN_TAKEN.
  createdAgent = await retryDerivedSlugRace(
    !supplied,
    (e) => e instanceof AgentUrnTakenError || isUrnUniqueViolationOf(e, ['Agent', 'Memory']),
    async () => {
      if (!supplied) agentUrn = await mintAgentUrn();
      for (let attempt = 1; ; attempt++) {
        const promotionOwner = systemMemoryId ? await observePromotionOwner(ctx.db, systemMemoryId) : null;
        try {
          return await createAgentTx(promotionOwner);
        } catch (e) {
          if (!(e instanceof PromotionOwnerDriftError)) throw e;
          if (attempt >= MAX_PROMOTION_OWNER_ATTEMPTS) {
            // #4218: a drift is only observed for a promotion, so `systemMemoryId` is set. Name the caller's OWN
            // reference when they gave one (#4140, cor:api:140:03), else the id; never a non-null assertion.
            if (promotionTargetName === undefined) throw e;
            throw promotionTargetNotFound(promotionTargetName);
          }
        }
      }
    },
  );
  function createAgentTx(promotionOwner: PromotionOwner | null) {
  return ctx.db.$transaction(async (tx) => {
    let resolvedSystemMemoryId: string;
    if (systemMemoryId) {
      // First locks of this transaction: the target's revokers wait on these.
      if (promotionOwner) {
        await lockAuthorityAnchors(tx, promotionTargetAnchors(ctx, systemMemoryId, promotionOwner), 'shared');
      }
      // #6228 — node writers hold this row FOR SHARE: wait for them before looking for specs, as updateAgent does.
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${systemMemoryId} FOR UPDATE`;
      const found = await tx.memory.findUnique({ where: { id: systemMemoryId }, select: PROMOTION_TARGET_SELECT });
      const decideCtx = promotionOwner ? await fencedPromotionCtx(ctx, tx, promotionOwner, found) : ctx;
      await assertPromotableSystemMemory(decideCtx, found, promotionTargetName ?? systemMemoryId);
      const target = found!;
      // spec 047 / #949: the promoted memory must share the agent's owner —
      // same org (org-owned) OR same user (user-owned). One shared assertion
      // so this path and updateAgent's first-attach can't drift.
      assertSystemMemoryOwner(
        { organizationId: resolvedOrgId, ownerUserId },
        { organizationId: target.organizationId, ownerUserId: target.ownerUserId, id: target.id },
      );
      const otherAgent = await tx.agent.findFirst({
        where: { systemMemoryId, deletedAt: null },
        select: { id: true },
      });
      if (otherAgent) {
        throw systemMemoryClaimedError();
      }
      await tx.memory.update({
        where: { id: systemMemoryId },
        data: {
          class: 'system',
          name: `${name} System`,
          visibility: null,
          // system-class memories must opt out of uploads (schema.prisma,
          // 006-asset-upload-redesign). Applies when promoting too, not
          // just on auto-provision. #519 review.
          acceptsUploads: false,
        },
      });
      resolvedSystemMemoryId = systemMemoryId;
    } else {
      // Auto-provision. The memory URN derives from the (unique) agent URN
      // so it's collision-free and stable. If a soft-deleted memory still
      // holds that URN (e.g. an earlier agent at this URN was deleted),
      // hard-delete it first — mirrors createMemory's URN-reclaim path.
      const systemMemoryUrn = `${agentUrn}-system`;
      const staleHolder = await tx.memory.findUnique({ where: { urn: systemMemoryUrn } });
      // Reclaim refuses a question-bearing memory. A revived holder remains
      // live and is treated as an occupied slot.
      const reclaimed = !!staleHolder?.deletedAt && await reclaimTombstonedMemory(tx, staleHolder.id, [ctx.userId], pendingEdgeRepairs);
      if (staleHolder && !reclaimed) {
        // #935: typed — under racing creates of the same name, the loser
        // can land HERE (the winner's system memory committed between the
        // agent-urn pre-check and this one), and allocation loops must see
        // the same slot-occupied refusal as every other urn collision.
        throw new AgentUrnTakenError(
          agentUrn,
          `A memory with URN "${systemMemoryUrn}" already exists`,
        );
      }
      const systemMemory = await tx.memory.create({
        data: {
          id: generateId(),
          organizationId: resolvedOrgId,
          ownerUserId,
          urn: systemMemoryUrn,
          name: `${name} System`,
          class: 'system',
          // system-class memories must opt out of uploads (schema.prisma,
          // 006-asset-upload-redesign — DB default is true; the asset gate
          // only checks Memory.acceptsUploads after write auth). #519 review.
          acceptsUploads: false,
          createdBy: ctx.userId ?? ctx.clientId ?? null,
        },
      });
      resolvedSystemMemoryId = systemMemory.id;
    }

    // #5016: one Agent more for its owner, the last lock this door takes. A refusal rolls back the system memory written above and, with it,
    // the skeleton; promoting an existing memory (`systemMemoryRef`) takes one out of the `memories` count and is never refused on that key.
    await requireOwnerHeadroom(tx, { owner: resolvedOrgId ? { organizationId: resolvedOrgId } : { userId: ownerUserId! }, key: 'agents', caller: ctx.userId ? { userId: ctx.userId } : null });
    const agent = await tx.agent.create({
      data: {
        // #2171 (R211): a NEW Agent offers owner and member unless told otherwise.
        // The column default stays owner-only so no existing row changes meaning.
        installationPolicy: { maxMembers: 'unlimited', memberRoles: memberRolesNorm } as Prisma.InputJsonValue,
        organizationId: resolvedOrgId, ownerUserId, urn: agentUrn, name, description, systemMemoryId: resolvedSystemMemoryId,
        visibility: agentVisibility,
        type: inferredType,
        surfaces: surfaces ?? defaultSurfaces,
        // #928 persona dressing — pure metadata (see schema.prisma).
        personaRole: personaRoleNorm,
        ...(input.usesTasks != null ? { usesTasks: input.usesTasks } : {}),
        ...(input.resetContextAfterTask != null ? { resetContextAfterTask: input.resetContextAfterTask } : {}),
        ...(input.mayEditAnyTask != null ? { mayEditAnyTask: input.mayEditAnyTask } : {}),
        ...(input.lifecycle != null ? { lifecycle: input.lifecycle } : {}),
        ...(input.contextCap != null ? { contextCap: parseContextCap(input.contextCap) } : {}),
        ...(input.openTaskLimit != null ? { openTaskLimit: parseOpenTaskLimit(input.openTaskLimit) } : {}),
        ...(input.waitingTaskWeight != null ? { waitingTaskWeightHundredths: parseWaitingTaskWeight(input.waitingTaskWeight) } : {}),
        createdBy: ctx.userId ?? ctx.clientId ?? null,
      },
      include: AGENT_INCLUDE,
    });
    // #3833: the skeleton parents (boot, boot:rules, processes, tasks), only the locs the effective memory lacks.
    await seedAgentSkeleton(tx, resolvedSystemMemoryId, ctx.userId ?? ctx.clientId ?? null);
    return agent;
  }).catch((e: unknown) => {
    // #935: under CONCURRENT creates the pre-check above races — the loser
    // surfaces as P2002 on the agent (or derived system-memory) urn unique
    // instead. Map it to the same typed refusal the pre-check throws, so
    // callers see a stable code instead of a raw P2002.
    // #5300: a derived slug's clash is left as it came, so the retry around this transaction judges the exact index.
    if (
      supplied &&
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002' &&
      String((e.meta as { target?: unknown } | undefined)?.target ?? '').includes('urn')
    ) {
      throw new AgentUrnTakenError(agentUrn);
    }
    throw e;
  });
  }
  await pendingEdgeRepairs.run(ctx.db);
  // #2199 (cor:rag:010:01 r17): a memory promoted to class='system' is always summary-indexed. Its existing nodes were
  // written while it was an ordinary memory, so stamp them for the drain (post-commit; a fresh auto-provisioned memory
  // is empty and every later write enqueues itself). Never fails the create.
  // #3833: a fresh memory now holds the seeded skeleton too, so stamp on every create.
  if (createdAgent.systemMemoryId) {
    await backfillMemoryEmbeddings(ctx.db, createdAgent.systemMemoryId).catch((err) => {
      console.warn('[createAgent] system memory embedding backfill failed:', err);
    });
  }
  return createdAgent;
}


/**
 * Bring an agent's system-memory URN in line with the agent's CURRENT URN,
 * after a rename (#1357, @codex).
 *
 * Runs after the rename commits, so two renames of one agent can race: the
 * second's sync can run first, find the memory still at the FIRST's old
 * derived URN and skip, and the first's sync then advance it only to the
 * intermediate URN — agent `C`, memory `B-system`. Writing the agent's URN as
 * read now, under the memory row lock, converges instead: every sync starts
 * after its own rename committed and syncs serialize on the memory lock, so
 * the last one to run sees the latest agent. Locks the MEMORY only (the agent
 * is read, not locked): locking the agent here would invert the attach path's
 * memory-then-agent order.
 *
 * Rewrites only a URN still on the DERIVED pattern of this request's old agent
 * URN — an author-chosen system-memory URN is never touched.
 */
export async function syncSystemMemoryUrn(
  db: Context['db'],
  args: { agentId: string; systemMemoryId: string; oldAgentUrn: string; actor: string | null },
): Promise<void> {
  const derivedOldUrn = `${args.oldAgentUrn}-system`;
  await db.$transaction(async (tx) => {
    const [lockedSys] = await tx.$queryRaw<{ urn: string }[]>`
      SELECT urn FROM memories WHERE id = ${args.systemMemoryId} FOR UPDATE
    `;
    const currentSysUrn = lockedSys?.urn;
    if (!currentSysUrn || currentSysUrn !== derivedOldUrn) return;
    const current = await tx.agent.findUnique({ where: { id: args.agentId }, select: { urn: true } });
    if (!current) return;
    const targetUrn = `${current.urn}-system`;
    if (targetUrn === currentSysUrn) return;
    await tx.memory.update({
      where: { id: args.systemMemoryId },
      data: { urn: targetUrn, updatedBy: args.actor },
    });
    await recordUrnRename(tx, {
      entityType: 'MEMORY',
      entityId: args.systemMemoryId,
      oldUrn: currentSysUrn,
      newUrn: targetUrn,
      createdBy: args.actor,
    });
  });
}

/**
 * Bring an agent's system-memory name in line with the agent's CURRENT name
 * (#1357, @codex): the same race as {@link syncSystemMemoryUrn} — two renames'
 * syncs landing in reverse order would leave the OLDER name — closed the same
 * way, by writing the agent's name as read under the memory row lock.
 */
export async function syncSystemMemoryName(
  db: Context['db'],
  args: { agentId: string; systemMemoryId: string; actor: string | null },
): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM memories WHERE id = ${args.systemMemoryId} FOR UPDATE`;
    const current = await tx.agent.findUnique({ where: { id: args.agentId }, select: { name: true } });
    if (!current) return;
    await tx.memory.update({
      where: { id: args.systemMemoryId },
      data: { name: `${current.name} System`, updatedBy: args.actor },
    });
  });
}

/**
 * #1946 — an imported Agent the parent's manager may learn about: one they can
 * read, or one the parent's org holds any AgentOrgGrant row for (the licence
 * the import flow itself is built on, active or not). Anything else throws
 * `AgentNotFoundError(ref)`, exactly as an absent Agent, so the import's own
 * refusals (MultiLevelImportError, MissingGrantError) never reach a caller
 * who couldn't otherwise know the Agent exists.
 */
async function requireKnownImportedAgent(
  ctx: Context,
  parent: { organizationId: string | null },
  importedAgentId: string,
  ref: string,
): Promise<void> {
  const imported = await ctx.db.agent.findUnique({ where: { id: importedAgentId } });
  try {
    await requireReadableAgent(ctx, imported, ref);
  } catch (e) {
    if (!(e instanceof AgentNotFoundError) || !imported || imported.deletedAt || !parent.organizationId) throw e;
    const licensed = await ctx.db.agentOrgGrant.findUnique({
      where: { orgId_agentId: { orgId: parent.organizationId, agentId: importedAgentId } },
      select: { orgId: true },
    });
    if (!licensed) throw e;
  }
}

/** #4225 (S4b): a context cap is a whole number of tokens from 1 (the column is a 32-bit integer), or null for none. */
function parseContextCap(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 2_147_483_647) {
    throw new GraphQLError('contextCap is a whole number of tokens from 1 to 2147483647, or null for no cap.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  return v;
}

/**
 * An Agent's open-task limit (free for work, cor:agt:060:05; Holger, 2026-12-01): how many pending or started tasks the
 * matcher lets one worker hold. A whole number from 1 to 100; `chk_agents_open_task_limit` holds the same range.
 */
export const OPEN_TASK_LIMIT_MAX = 100;

/**
 * #6113 (slice 1 of #6106): an Agent's waiting-task weight, how much a started task that only waits on an open child counts
 * toward the open-task limit (cor:agt:060:05, cor:agt:050:04). A decimal from 0.1 to 1 with at most two places (floor,
 * ceiling and default are Proposed and tunable). Stored in hundredths so a sum is compared exactly; `chk_agents_waiting_task_weight`
 * holds the same range. Returns hundredths.
 */
export const WAITING_TASK_WEIGHT_MIN_HUNDREDTHS = 10;
function parseWaitingTaskWeight(v: unknown): number {
  // Judged on the value as sent: in range, and equal to its own two-decimal form, so nothing is rounded into range.
  if (typeof v === 'number' && v >= WAITING_TASK_WEIGHT_MIN_HUNDREDTHS / 100 && v <= 1) {
    const hundredths = Math.round(v * 100);
    if (hundredths / 100 === v) return hundredths;
  }
  throw new GraphQLError('waitingTaskWeight is a number from 0.1 to 1 with at most two decimal places.', { extensions: { code: 'BAD_USER_INPUT' } });
}

function parseOpenTaskLimit(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > OPEN_TASK_LIMIT_MAX) {
    throw new GraphQLError(`openTaskLimit is a whole number from 1 to ${OPEN_TASK_LIMIT_MAX}.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  return v;
}

export const agentMutations = {
    createAgent: async (
      _: unknown,
      { orgRef: orgId, name, slug, description, systemMemoryRef, visibility, type, surfaces, personaRole, usesTasks, resetContextAfterTask, mayEditAnyTask, lifecycle, contextCap, openTaskLimit, waitingTaskWeight, memberRoles }: { orgRef?: string | null; name: string; slug?: string | null; description?: string; systemMemoryRef?: string | null; visibility?: string; type?: 'ASSISTANT' | 'CHATBOT'; surfaces?: string[]; personaRole?: string; usesTasks?: boolean | null; resetContextAfterTask?: boolean | null; mayEditAnyTask?: boolean | null; lifecycle?: 'LONG_LIVED' | 'SHORT_LIVED' | null; contextCap?: number | null; openTaskLimit?: number | null; waitingTaskWeight?: number | null; memberRoles?: string[] | null },
      ctx: Context,
    ) => {
      // spec 047: an agent is owned by EXACTLY ONE of an org or a user. `orgRef`
      // present ⇒ org-owned (org ADMIN); `orgRef` omitted ⇒ user-owned by the
      // caller, namespaced under their `@<handle>`. The chosen `namespace` is
      // the URN owner-atom (org domain OR `@<handle>`) — the rest of the compose
      // path is identical, and the system memory inherits the same owner.
      // #5902 (cor:agt:050:09, Proposed there; #3030/#6053 doctrine): a request that named a refused session binding is
      // refused first when it names the "edit any task" setting.
      if (mayEditAnyTask !== undefined) refuseRefusedSessionBinding(ctx, 'mayEditAnyTask');
      let resolvedOrgId: string | null = null;
      let ownerUserId: string | null = null;
      let namespace: string;
      // An EMPTY-STRING orgId is a malformed request, not a personal-create
      // signal — reject it explicitly so a client bug can't silently bypass the
      // org resolution + ADMIN gate and create a personal agent instead (empty
      // string is a common "unset" sentinel elsewhere in this file). Omit orgId
      // entirely to create a personal agent. (Copilot review, #682.)
      if (orgId !== undefined && orgId !== null && orgId.trim() === '') {
        throw new GraphQLError('orgRef must be a non-empty organization ID or URN — omit it entirely to create a personal agent.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      if (orgId) {
        // 007-entity-id-or-urn: orgId may be ID, bare URN, or prefixed URN.
        const { id } = await resolveOrgRef(ctx.db, orgId);
        await requireOrgRole(ctx, id, 'ADMIN');
        const org = await ctx.db.organization.findUniqueOrThrow({ where: { id }, select: { urn: true } });
        resolvedOrgId = id;
        namespace = org.urn;
      } else {
        if (!ctx.userId) {
          throw new GraphQLError('Creating a personal agent requires an authenticated user.', { extensions: { code: 'UNAUTHENTICATED' } });
        }
        const user = await ctx.db.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { handle: true } });
        const handle = normalizeHandleOrNull(user.handle);
        if (!handle) {
          throw new GraphQLError('Your account needs a valid handle before you can create a personal agent. Set one in your profile.', { extensions: { code: 'BAD_USER_INPUT' } });
        }
        ownerUserId = ctx.userId;
        // #697 v2: a user-owned root is the BARE handle — no `@` sigil (the
        // per-server principal pool makes handle/org names disjoint, so the
        // sigil is unnecessary and would break round-trip: emission strips it,
        // so a stored `@handle:slug` can't be found from the emitted
        // `hrn:agent:handle:slug`). The legacy `@handle:...` INPUT form still
        // resolves migrated rows via the stored alias map (#697 Task A).
        namespace = handle;
      }
      // #4140: the system-memory ref resolves AFTER the org / personal authority above (resolving earlier
      // would answer a non-admin differently for a missing and an existing memory). An empty value is
      // "absent" (auto-provision), exactly as before, and is never resolved. A miss gets the one uniform
      // not-found naming the caller's ref; a malformed relative URN keeps its separate typed refusal.
      let systemMemoryId: string | undefined;
      if (systemMemoryRef) {
        try {
          systemMemoryId = (await resolveMemoryRef(ctx.db, systemMemoryRef)).id;
        } catch (e) {
          if (isUnresolvedTarget(e)) throw promotionTargetNotFound(systemMemoryRef);
          throw e;
        }
      }
      // #5902: after the person gates above (a caller who may not create still gets their refusal), a worker-bound
      // session never sets the "edit any task" setting, whoever holds it. No target exists yet to probe.
      if (mayEditAnyTask !== undefined) assertNoWorkerSessionAgentManagement(ctx, 'mayEditAnyTask');
      // #935: authorization + owner resolution above, provisioning in the
      // shared core.
      return createAgentCore(ctx, {
        organizationId: resolvedOrgId,
        ownerUserId,
        namespace,
        name,
        slug,
        description,
        systemMemoryId,
        systemMemoryRef: systemMemoryRef || undefined,
        visibility,
        type,
        surfaces,
        personaRole,
        usesTasks,
        resetContextAfterTask,
        mayEditAnyTask,
        lifecycle,
        contextCap,
        openTaskLimit,
        waitingTaskWeight,
        memberRoles,
      });
    },

    updateAgent: async (
      _: unknown,
      { ref, name, urn, description, systemMemoryRef, visibility, listedOnMarketplace, type, surfaces, personaRole, usesTasks, resetContextAfterTask, mayEditAnyTask, lifecycle, contextCap, openTaskLimit, waitingTaskWeight, registerDefaults, memberRoles, defaultChatHome, chatTurnLimits }: { ref: string; name?: string; urn?: string; description?: string; systemMemoryRef?: string | null; visibility?: string; listedOnMarketplace?: boolean; type?: 'ASSISTANT' | 'CHATBOT'; surfaces?: string[]; personaRole?: string | null; usesTasks?: boolean | null; resetContextAfterTask?: boolean | null; mayEditAnyTask?: boolean | null; lifecycle?: 'LONG_LIVED' | 'SHORT_LIVED' | null; contextCap?: number | null; openTaskLimit?: number | null; waitingTaskWeight?: number | null; registerDefaults?: { mentionOnly?: boolean | null } | null; memberRoles?: string[] | null; defaultChatHome?: 'APP_SHARED' | 'PERSONAL' | 'PRIVATE' | null; chatTurnLimits?: unknown },
      ctx: Context,
    ) => {
      // #929 review: normalize persona dressing (blank-after-trim clears).
      const personaRoleNorm = normalizePersonaField(personaRole);
      // #789 / cor:api:140 — was a PK-only findUniqueOrThrow, so a caller
      // holding a URN or handle had to pre-resolve it. Resolution is not
      // authorization (#554): the resource-scoped gate below still runs on the
      // RESOLVED agent. #1944: resolved through the read gate, so a caller who
      // can't read the Agent is answered as if it were absent.
      // #5902 (cor:agt:050:09, Proposed there): naming the "edit any task" setting puts this call under the #3030/#6053
      // worker-session doctrine (agentManagementWorkerSession.ts): a refused session binding is refused first, and under a
      // worker session a target that does not resolve answers with the worker refusal, not its not-found.
      // #6530 BLIND F2: NAMING the field (null included) is what the worker-session refusal judges; persisting reads != null.
      const setsMayEditAnyTask = mayEditAnyTask !== undefined;
      if (setsMayEditAnyTask) refuseRefusedSessionBinding(ctx, 'mayEditAnyTask');
      const agent = setsMayEditAnyTask
        ? await absentAsWorkerRefusal(ctx, 'mayEditAnyTask', () => resolveReadableAgentRef(ctx, ref), (e) => e instanceof AgentNotFoundError)
        : await resolveReadableAgentRef(ctx, ref);
      const { id } = agent;
      await requireAgentAccess(ctx, agent, 'ADMIN');
      const validatedChatLimits = validateChatLimitSettings(chatTurnLimits);
      // #2171 (R211): validated after the gate, so a caller who may not edit sees the refusal, not a shape error.
      // Omitted and null both mean unchanged; an empty list is refused, not a reset.
      const memberRolesNorm = memberRoles == null ? undefined : normalizeMemberRoles(memberRoles);
      // spec 047 (codex review, #682): a user-owned agent is owner-only in v1 —
      // it must NEVER become non-PERSONAL. The create-time guard alone is
      // insufficient: without this, an owner could create a PERSONAL agent and
      // then update it to PUBLIC, which would expose its definition AND let a
      // foreign org install it (folding the user-owned system memory into that
      // App's readable set). Applies to a user-owned agent (ownerUserId set).
      if (agent.ownerUserId !== null && visibility !== undefined && visibility !== 'PERSONAL') {
        throw new GraphQLError('A personal (user-owned) agent must stay PERSONAL — sharing a user-owned agent is not supported yet.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      // cor:acl:080:03 — congruence invariant: an agent may become PUBLIC only
      // if every knowledge memory it links (excluding per-user personal/private)
      // is itself PUBLIC. Checked against the CURRENT links before persisting.
      // cor:acl:080:03 — congruence: an agent may become PUBLIC only if every
      // knowledge memory it links is itself PUBLIC, and (#1349) only if it
      // holds no read-write knowledge. Checked ONCE, under the agent row lock
      // in the transaction below.
      //
      // There WAS an unlocked fail-fast here, added when the locked check was
      // the only one and the systemMemoryId promotion still committed ahead of
      // it: the fail-fast kept a refusal in front of that write. Deferring the
      // promotion into the deciding transaction and moving the URN/name syncs
      // after it removed every externally visible mutation that preceded the
      // decision, which removed the fail-fast's last correctness role. It is
      // deleted rather than kept as an optimisation: a duplicated
      // authorization check that no test can distinguish is the drift
      // `AGENTS.md` warns about, and its mutant went green the moment the last
      // write moved out from behind it (@codex, PR #1357).
      // #5789: the slug is derived here; the full URN is composed INSIDE the transaction, from the organization root read
      // under that row's FOR SHARE lock (see below), so an organization rename that commits while this request waits is
      // the root it writes under.
      let newUrn: string | undefined;
      let renamedSlug: string | undefined;
      if (urn !== undefined) {
        if (!agent.organizationId) {
          throw new GraphQLError('Renaming via urn is not supported for user-owned agents.', { extensions: { code: 'BAD_USER_INPUT' } });
        }
        renamedSlug = deriveSlugFromName(urn); // #574: slugify the explicit rename slug
      }

      // ── systemMemoryId: first-attach is allowed, but unset/change are not.
      // Rationale: once an agent has a brain, swapping it destroys the
      // scaffold and confuses the UX. Users who want a different brain
      // should delete the agent and create a new one.
      // Set when a first-attach promotion is due; performed inside the
      // deciding transaction so a refusal cannot leave it half-applied (#1364).
      let promoteSystemMemoryId: string | null = null;
      let promoteObservedOwner: PromotionOwner | null = null;
      if (systemMemoryRef !== undefined) {
        // #4140. Empty / null is an unset request (refused when one is attached, a no-op otherwise: it
        // is never resolved and never reaches the FK column).
        const refusedChange = () => new GraphQLError(
          // Typed, like the in-transaction twin below (#2856, cor:api:260:01): a plain
          // Error reads as a fault, but this is a refusal of the caller's own input.
          "Cannot unset or change an agent's system memory. Delete the agent to replace it.",
          { extensions: { code: 'BAD_USER_INPUT' } },
        );
        let incoming: string | null = null;
        if (agent.systemMemoryId) {
          // Already attached: the caller is ADMIN (gate above) and this adds no owner-act gate. A ref that
          // is not the CURRENT system memory (other, missing, unreadable or empty) gets this ONE refusal,
          // so it cannot tell a missing memory from an existing one. A malformed relative URN keeps its
          // own typed refusal (shape, not existence).
          if (!systemMemoryRef) throw refusedChange();
          try {
            incoming = (await resolveMemoryRef(ctx.db, systemMemoryRef)).id;
          } catch (e) {
            if (isUnresolvedTarget(e)) throw refusedChange();
            throw e;
          }
          if (incoming !== agent.systemMemoryId) throw refusedChange();
        }
        if (!agent.systemMemoryId && systemMemoryRef) {
          // #1818 review (Emerson P2-C): on a USER-owned agent, first-attach is
          // the OWNER's act. An admin managing the agent (#1787) must not
          // re-point its definition at one of the owner's other memories — the
          // promotion would manufacture a "definition" the admin's read arm
          // then reaches, and deleteAgent would destroy it.
          if (agent.ownerUserId !== null && ctx.userId !== agent.ownerUserId) {
            throw new GraphQLError("Attaching a system memory to a user-owned Agent is its owner's act.", {
              extensions: { code: 'FORBIDDEN' },
            });
          }
          // First-attach: verify the target memory exists, belongs to this
          // org, and isn't already another agent's system memory. These are
          // READS ONLY — the promotion WRITE now happens in the deciding
          // transaction below (#1364, @codex on PR #1357).
          //
          // It used to be a bare `ctx.db.memory.update` right here, outside any
          // transaction. That was safe only while the congruence check ran
          // earlier in the function; once that check moved under the agent lock
          // (to close a publication race), a refused publication could leave
          // this memory converted to class='system' with its visibility cleared
          // and uploads disabled, attached to nothing. Deferring the write is
          // what makes the refusal and the promotion succeed or fail together.
          // First attach: the owner-act gate above precedes resolution (#4140); a miss is the uniform
          // not-found naming the caller's ref, like every other not-found of this door.
          try {
            incoming = (await resolveMemoryRef(ctx.db, systemMemoryRef)).id;
          } catch (e) {
            if (isUnresolvedTarget(e)) throw promotionTargetNotFound(systemMemoryRef);
            throw e;
          }
          const found = await ctx.db.memory.findUnique({ where: { id: incoming } });
          await assertPromotableSystemMemory(ctx, found, systemMemoryRef);
          const target = found!;
          // #949: was a bare `target.organizationId !== agent.organizationId`,
          // which for a USER-owned agent compares `null !== null` ⇒ false and
          // waves through ANOTHER user's memory
          // (findings:org-xor-owner-null-comparison-bypass). The shared
          // assertion branches on the ownership class first.
          assertSystemMemoryOwner(agent, {
            organizationId: target.organizationId,
            ownerUserId: target.ownerUserId,
            id: target.id,
          });
          const otherAgent = await ctx.db.agent.findFirst({
            where: { systemMemoryId: incoming, deletedAt: null, id: { not: id } },
            select: { id: true },
          });
          if (otherAgent) {
            throw systemMemoryClaimedError();
          }
          promoteSystemMemoryId = incoming;
          promoteObservedOwner = { organizationId: target.organizationId, ownerUserId: target.ownerUserId, userId: target.userId };
          // These validations are re-run under the row locks in the deciding
          // transaction (@codex, PR #1357). Reading them here first keeps the
          // common refusal cheap and its message early; the authoritative pass
          // is the locked one, because two concurrent first-attaches could each
          // observe `systemMemoryId` as null — or each see no other claimant —
          // and both promote, leaving two promoted memories or one memory
          // claimed by two agents.
        }
      }

      // #1364 (@codex P2, PR #1357) — the system-memory URN and NAME syncs
      // used to run HERE, each committing its own transaction BEFORE the
      // deciding one below. A publication refused by the locked congruence
      // check (an attach landing after the fail-fast) therefore left the system
      // memory renamed or retitled under an agent that never changed. They are
      // best-effort by design — a failure must not fail the agent update — so
      // rather than fold them into the deciding transaction and change that,
      // they now run AFTER it, where a refusal can no longer reach them.
      // #1079 — the rename and its alias record commit together (see the App arm
      // in resolvers.mutation.app.ts for why they cannot be separate).
      // #1364 — bounded retry around the deciding transaction. The only thing
      // that raises AgentLinkSetChangedError is the post-lock re-scan below,
      // and once this transaction holds the agent lock no further link can be
      // added, so a single retry is normally enough; the cap is there so a
      // pathological loop fails loudly instead of spinning.
      const MAX_PUBLISH_ATTEMPTS = 3;
      let published: Awaited<ReturnType<typeof ctx.db.agent.update>> | undefined;
      // The agent URN this request actually overwrote, read under the agent
      // lock (@codex, PR #1357). The pre-transaction read can be stale: when a
      // concurrent rename commits first, the URN this request replaces is
      // THAT rename's, and a sync keyed on the stale read skips a memory the
      // other request already advanced.
      let predecessorUrn: string | undefined;
      for (let attempt = 1; ; attempt++) {
      try {
      published = await ctx.db.$transaction(async (tx) => {
        // #2171 (BLIND/LOCAL on PR #2465): a memberRoles edit decides what a
        // manager may later grant, so its authority is re-checked HERE, in the
        // deciding transaction, behind the same anchors a revoker takes
        // exclusively (the withAuthorizedTx protocol, whose order this keeps:
        // advisory anchors, then org/user rows, then the memory and agent rows
        // below). The pre-transaction gate alone left the authorize-then-write
        // window open: a manager demoted in between still landed the edit.
        // A first-attach promotion's target anchors join the SAME single
        // advisory acquisition (one sorted order), ahead of every row lock.
        const promotionAnchors = promoteSystemMemoryId && promoteObservedOwner
          ? promotionTargetAnchors(ctx, promoteSystemMemoryId, promoteObservedOwner)
          : [];
        // #5902: the "edit any task" setting widens a task write gate, so, like memberRoles, its authority is re-judged
        // here behind the anchors, and the worker-session refusal follows the person re-check (agentManagementWorkerSession.ts).
        const rejudged = memberRolesNorm !== undefined || setsMayEditAnyTask;
        if (!rejudged && promotionAnchors.length > 0) {
          await lockAuthorityAnchors(tx, promotionAnchors, 'shared');
        }
        if (rejudged) {
          const anchors: AuthorityAnchor[] = [
            { kind: 'agent', id },
            ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
            ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
            ...(ctx.userId ? [{ kind: 'user' as const, id: ctx.userId }] : []),
          ];
          await lockAuthorityAnchors(tx, [...anchors, ...promotionAnchors], 'shared');
          if (agent.organizationId) await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${agent.organizationId} FOR SHARE`;
          for (const uid of new Set(anchors.filter((a) => a.kind === 'user').map((a) => a.id)).values()) {
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${uid} FOR SHARE`;
          }
          const live = await liveTxContext(ctx, tx);
          const current = await tx.agent.findUnique({ where: { id } });
          if (!current || current.deletedAt) throw authorizationDenied();
          if (current.organizationId !== agent.organizationId || current.ownerUserId !== agent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the update');
          }
          await requireAgentAccess(live, current, 'ADMIN');
          if (setsMayEditAnyTask) assertNoWorkerSessionAgentManagement(live, 'mayEditAnyTask');
        }
        // Lock and RE-READ the urn inside the transaction (PR #1080 review,
        // Codex + Copilot P2). The row above was read before the transaction
        // opened, so two concurrent renames could both record the SAME old urn
        // and the intermediate identity — committed, and returned to whoever
        // made the first call — would never be aliased at all. Reading under
        // FOR UPDATE serializes the renames and makes each one record the urn it
        // actually superseded. `updateOrganization` already did this; the three
        // single-entity paths did not.
        // #1349 (@codex, PR #1357) — publication must serialize with a
        // concurrent narrowing of the knowledge it links. `updateMemory` takes
        // `FOR UPDATE` on the memory row, so locking the linked memories here
        // makes the two contend: otherwise this check saw them still PUBLIC
        // while the narrowing's own check saw no PUBLIC agent yet, and both
        // committed — a PUBLIC agent referencing non-public knowledge.
        //
        // LOCKED BEFORE THE AGENT ROW, and ordered by id. The attach path locks
        // memory-then-agent (see lockAttachmentPair), so taking them in the
        // other order here would deadlock against it; ordering the memory set
        // by id keeps two concurrent publications consistent with each other.
        // An attach that adds a link to a memory outside this set still cannot
        // slip past: it must take the agent lock below, which this transaction
        // holds until it commits.
        // #5789 (hrn:node:hadronmemory.com:specs:cor:urn:030:01): a URN rename holds the organization row FOR SHARE before
        // its memory and agent locks (lock order organization -> memories -> agents -> apps) and composes its target from
        // the root read under that lock. An organization rename holds the row FOR UPDATE through its cascade, so the two
        // serialize there: composed from a root read before the wait, this request wrote a URN under an organization
        // name that no longer existed.
        if (renamedSlug !== undefined) {
          const [root] = await tx.$queryRaw<{ urn: string }[]>`
            SELECT urn FROM organizations WHERE id = ${agent.organizationId} FOR SHARE
          `;
          if (!root) throw new Error(`Agent ${id}: its organization row is missing`);
          newUrn = `${root.urn}:${renamedSlug}`;
        }
        let lockedMemoryIds: string[] = [];
        if (visibility === 'PUBLIC') {
          const linked = await tx.agentMemoryItem.findMany({
            where: { agentId: id, deletedAt: null },
            select: { memoryId: true },
            orderBy: { memoryId: 'asc' },
          });
          lockedMemoryIds = linked.map((l: { memoryId: string }) => l.memoryId);
        }
        // The promotion target belongs in the SAME ordered lock set (@codex P2,
        // PR #1357). Its `tx.memory.update` below would otherwise wait for that
        // row's lock AFTER this transaction has taken the agent lock — an
        // agent-then-memory acquisition, inverting `lockAttachmentPair`'s
        // memory-then-agent order and deadlocking against a concurrent attach
        // of the same pair. Exactly the hazard the lock-order note warns about;
        // taking it here, in id order, with the rest, is the fix.
        if (promoteSystemMemoryId && !lockedMemoryIds.includes(promoteSystemMemoryId)) {
          lockedMemoryIds = [...lockedMemoryIds, promoteSystemMemoryId].sort();
        }
        // #5427 (cor:urn:030:01): a rename moves the derived system address in THIS transaction, so the system memory
        // joins the ordered memory lock set, ahead of the agent row (memory-then-agent, like every other path).
        if (renamedSlug !== undefined && agent.systemMemoryId && !lockedMemoryIds.includes(agent.systemMemoryId)) {
          lockedMemoryIds = [...lockedMemoryIds, agent.systemMemoryId].sort();
        }
        for (const memoryId of lockedMemoryIds) {
          await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
        }
        const [lockedRow] = await tx.$queryRaw<{ urn: string }[]>`
          SELECT urn FROM agents WHERE id = ${id} FOR UPDATE
        `;
        predecessorUrn = lockedRow?.urn;
        // #2171: the roles edit is a read-modify-write of the policy JSON, so it
        // reads the stored policy HERE, under the agent row lock, and merges
        // memberRoles only: maxMembers and selfJoinRole survive, and a concurrent
        // edit cannot be lost. The same row is what an admission holds FOR SHARE.
        let mergedPolicy: Prisma.InputJsonValue | undefined;
        if (memberRolesNorm !== undefined) {
          const stored = await tx.agent.findUniqueOrThrow({ where: { id }, select: { installationPolicy: true } });
          const current = (stored.installationPolicy ?? {}) as Record<string, unknown>;
          mergedPolicy = {
            ...current,
            maxMembers: current.maxMembers ?? 'unlimited',
            memberRoles: memberRolesNorm,
          } as Prisma.InputJsonValue;
        }
        if (visibility === 'PUBLIC') {
          // Re-scan the link set now that the agent row is LOCKED (#1364,
          // @codex on PR #1357). The scan above happened before this lock, so
          // an attach could commit in between and add a link whose memory is
          // therefore absent from `lockedMemoryIds` — and a concurrent
          // narrowing of that memory would then be serialized against nothing.
          //
          // The repair is a RETRY, not a second round of locking: taking a
          // memory lock while already holding the agent lock would be
          // agent-then-memory, inverting the attach path's memory-then-agent
          // order and deadlocking. Aborting releases both locks; the next
          // attempt sees the new link in its snapshot and locks it properly.
          // No attach can add a further link once this lock is held, so the
          // retry converges.
          // UNPROVEN BY TEST, and kept, for the same reason as the deferred
          // promotion above: staging it needs THREE transactions to interleave
          // (an attach committing between the snapshot and this lock, plus a
          // narrowing of that new memory). The suite stays green without it;
          // the hole it closes is a PUBLIC agent linked to non-public
          // knowledge.
          const afterLock = await tx.agentMemoryItem.findMany({
            where: { agentId: id, deletedAt: null },
            select: { memoryId: true },
            orderBy: { memoryId: 'asc' },
          });
          const now = afterLock.map((l: { memoryId: string }) => l.memoryId);
          // Compare against the LINK set, not the lock set: the lock set may
          // additionally carry the promotion target, which is not a link.
          if (now.some((m: string) => !lockedMemoryIds.includes(m))) {
            throw new AgentLinkSetChangedError();
          }
        }
        // cor:acl:080:03 — congruence invariant: an agent may become PUBLIC
        // only if every knowledge memory it links (excluding per-user
        // personal/private) is itself PUBLIC, and (#1349) only if it holds no
        // read-write knowledge. Run under the row lock taken just above, so an
        // attach or re-role racing this publication serializes behind it
        // instead of both observing a state the other is about to change.
        if (visibility === 'PUBLIC') {
          await assertAgentPublicAllowed(tx, id);
        }
        // The deferred first-attach promotion (#1364): inside THIS transaction,
        // after the congruence decision, so a refusal rolls it back with
        // everything else instead of leaving a mutated orphan.
        //
        // PINNED, though not by the case it exists for (harness #25): moving
        // this write back outside the transaction fails the two concurrent
        // system-memory claim tests (they time out on the lock). The #1364
        // orphan itself — a publication refused by a link committing between
        // the early fail-fast and this locked decision, yet still promoting the
        // memory — has never been staged (20 paired-race iterations), so that
        // specific interleaving remains argued, not measured.
        if (promoteSystemMemoryId) {
          // AUTHORITATIVE re-validation, under the locks taken above (@codex,
          // PR #1357). `lockedAgentRow` is this agent read inside the
          // transaction; the target row is locked in the ordered set.
          const lockedAgent = await tx.agent.findUniqueOrThrow({
            where: { id },
            select: { systemMemoryId: true, organizationId: true, ownerUserId: true, name: true },
          });
          if (lockedAgent.systemMemoryId && lockedAgent.systemMemoryId !== promoteSystemMemoryId) {
            throw new GraphQLError(
              "Cannot unset or change an agent's system memory. Delete the agent to replace it.",
              { extensions: { code: 'BAD_USER_INPUT' } },
            );
          }
          // The target's liveness is judged twice: `target.deletedAt` in assertPromotableSystemMemory and, behind it, the
          // readable check (getAccessibleMemoryIds never lists a deleted memory). Removing either alone leaves the
          // deleted-target test green, both turn it red; mutation-check-1349.sh #63 is an expected survivor for that (#6620).
          const lockedFound = await tx.memory.findUnique({
            where: { id: promoteSystemMemoryId },
            select: PROMOTION_TARGET_SELECT,
          });
          await assertPromotableSystemMemory(
            await fencedPromotionCtx(ctx, tx, promoteObservedOwner!, lockedFound),
            lockedFound,
            systemMemoryRef!,
          );
          const lockedTarget = lockedFound!;
          assertSystemMemoryOwner(lockedAgent, {
            organizationId: lockedTarget.organizationId,
            ownerUserId: lockedTarget.ownerUserId,
            id: lockedTarget.id,
          });
          const claimedElsewhere = await tx.agent.findFirst({
            where: { systemMemoryId: promoteSystemMemoryId, deletedAt: null, id: { not: id } },
            select: { id: true },
          });
          if (claimedElsewhere) {
            throw systemMemoryClaimedError();
          }
          await tx.memory.update({
            where: { id: promoteSystemMemoryId },
            data: {
              // 035-visibility-enum-cleanup: mark via class; clear visibility
              // (forbidden non-null on class='system'). Agent visibility no
              // longer propagates onto the system memory.
              class: 'system',
              // The LOCKED agent's name, not the pre-transaction snapshot
              // (@copilot, PR #1357): a rename committing in between would
              // otherwise leave the promoted memory named after the old one.
              name: `${name ?? lockedAgent.name} System`,
              visibility: null,
              // system-class memories must opt out of uploads (schema.prisma,
              // 006-asset-upload-redesign). #519 review.
              acceptsUploads: false,
            },
          });
        }
        if (newUrn !== undefined) {
          // #5427: a slug another Agent row holds (live or deleted) or a system address another memory holds is a typed
          // refusal, decided before the alias is written, so nothing half-applies.
          await assertRenameTargetFree(tx, { agentId: id, ownUrn: lockedRow?.urn ?? agent.urn, newUrn, systemMemoryId: agent.systemMemoryId });
          await recordUrnRename(tx, {
            entityType: 'AGENT',
            entityId: id,
            // Recorded verbatim: the `urn` column already holds the normalized
            // lookup form the resolvers query.
            oldUrn: lockedRow?.urn ?? agent.urn,
            newUrn,
            createdBy: ctx.userId ?? ctx.clientId ?? null,
          });
          // #5427: the system memory on the DERIVED `<urn>-system` address moves with the Agent, in the same transaction, so
          // a collision rolls both back and the Agent is never renamed ahead of a failed system move. It was locked above
          // (memory-then-agent). An author-chosen system address never moves; a memory first attached by this same call
          // (no system memory in the snapshot) keeps the best-effort sync after the commit.
          // Read under the agent row lock taken above (the race harness of #5789 pauses on that lock's exact SELECT, so it
          // stays as it was and the system memory is read separately).
          const sysId = (await tx.agent.findUnique({ where: { id }, select: { systemMemoryId: true } }))?.systemMemoryId;
          if (sysId && sysId === agent.systemMemoryId) {
            const [sys] = await tx.$queryRaw<{ urn: string }[]>`SELECT urn FROM memories WHERE id = ${sysId}`;
            const oldAgentUrn = lockedRow?.urn ?? agent.urn;
            if (sys?.urn === `${oldAgentUrn}-system` && newUrn !== oldAgentUrn) {
              const actor = ctx.userId ?? ctx.clientId ?? null;
              await tx.memory.update({ where: { id: sysId }, data: { urn: `${newUrn}-system`, updatedBy: actor } });
              await recordUrnRename(tx, { entityType: 'MEMORY', entityId: sysId, oldUrn: sys.urn, newUrn: `${newUrn}-system`, createdBy: actor });
            }
          }
        }
        return tx.agent.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(newUrn !== undefined ? { urn: newUrn } : {}),
          ...(description !== undefined ? { description } : {}),
          // #4140: only a first-attach writes the column, with the RESOLVED id (never the raw argument).
          ...(promoteSystemMemoryId ? { systemMemoryId: promoteSystemMemoryId } : {}),
          ...(visibility !== undefined ? { visibility: visibility as AgentVisibility } : {}),
          // cor:acl:080:04 — opt-in marketplace catalogue flag (advertisement,
          // not access; independent of visibility). NOT NULL column: an explicit
          // null is treated like an omitted arg (no change), not a NULL write.
          ...(listedOnMarketplace != null ? { listedOnMarketplace } : {}),
          ...(type !== undefined ? { type } : {}),
          ...(surfaces !== undefined ? { surfaces } : {}),
          // #928 persona dressing — pure metadata. An explicit null (or a
          // blank-after-trim string) clears the field; omitted preserves.
          ...(personaRoleNorm !== undefined ? { personaRole: personaRoleNorm } : {}),
          ...(usesTasks != null ? { usesTasks } : {}),
          // #2162 (cor:agt:050:27, R116): the same gate and lock as usesTasks; null and omitted change nothing. Turning
          // it off cancels nothing in flight: a reset's claim re-reads it (SETTING_OFF).
          ...(resetContextAfterTask != null ? { resetContextAfterTask } : {}),
          // #5902 (cor:agt:050:09): the same gate, re-judged above under the anchors; null and omitted change nothing.
          // Turning it off refuses the worker's next edit (the task door reads it FOR SHARE); edits already made stay.
          ...(mayEditAnyTask != null ? { mayEditAnyTask } : {}),
          // #4224 (S3 of #4229): the same gate and lock as usesTasks; null and omitted change nothing. It moves no
          // session or process by itself: the desired-state query reads it at each call.
          ...(lifecycle != null ? { lifecycle } : {}),
          // #4225 (S4b of #4229): the same gate and lock as usesTasks. Omitted leaves it; an explicit null clears it (no
          // cap). Lowering or removing it cancels nothing in flight: a reset's claim re-reads it (SETTING_OFF).
          ...(contextCap === null ? { contextCap: null } : contextCap !== undefined ? { contextCap: parseContextCap(contextCap) } : {}),
          // The open-task limit: the same gate and lock as usesTasks; null and omitted change nothing. Lowering it takes
          // no task from a worker: the matcher re-reads it under the worker lock, so it only stops further matches.
          ...(openTaskLimit != null ? { openTaskLimit: parseOpenTaskLimit(openTaskLimit) } : {}),
          // #6113: the same gate and lock as openTaskLimit; null and omitted change nothing. Raising it makes a waiting task
          // count more, which takes no task from a worker either.
          ...(waitingTaskWeight != null ? { waitingTaskWeightHundredths: parseWaitingTaskWeight(waitingTaskWeight) } : {}),
          // #5027 (cor:acl:030:01): the same gate and lock as usesTasks. Omitted leaves it; an explicit null clears it
          // (today's behaviour). The enum is checked by the schema, so no other value reaches here.
          ...(defaultChatHome !== undefined ? { defaultChatHome } : {}),
          ...(validatedChatLimits !== undefined ? { chatTurnLimits: validatedChatLimits === null ? Prisma.DbNull : validatedChatLimits } : {}),
          // Spec 049 Phase 5: the install-row defaults — a scalar declaration,
          // stored as given; null clears to the platform defaults.
          ...(mergedPolicy !== undefined ? { installationPolicy: mergedPolicy } : {}),
          ...(registerDefaults !== undefined
            ? { registerDefaults: registerDefaults === null ? Prisma.JsonNull : { mentionOnly: registerDefaults.mentionOnly === true } }
            : {}),
        },
        include: AGENT_INCLUDE,
        });
      });
      } catch (err) {
        if (err instanceof AgentLinkSetChangedError && attempt < MAX_PUBLISH_ATTEMPTS) continue;
        // The first-attach target's owner moved before its anchors were held:
        // re-derive them from the current owner and decide again. Out of
        // attempts, the uniform not-found (never an existence signal).
        if (err instanceof PromotionOwnerDriftError) {
          if (attempt >= MAX_PROMOTION_OWNER_ATTEMPTS) throw promotionTargetNotFound(systemMemoryRef!);
          promoteObservedOwner = await observePromotionOwner(ctx.db, promoteSystemMemoryId!);
          if (!promoteObservedOwner) throw promotionTargetNotFound(systemMemoryRef!);
          continue;
        }
        // #5427: another rename or create took the slug, or a memory took the derived system address, between the check above and
        // the write (the same `urn` uniques; the whole rename has rolled back): typed too.
        if (newUrn !== undefined && isUrnUniqueViolationOf(err, ['Agent', 'Memory'])) throw agentRenameTaken(newUrn);
        if (err instanceof AgentLinkSetChangedError) {
          throw new GraphQLError(
            'The agent\'s knowledge links kept changing while publishing it; retry the request.',
            { extensions: { code: 'CONFLICT', reason: 'AGENT_LINKS_CHANGED' } },
          );
        }
        throw err;
      }
      break;
      }

      // #2199: a memory promoted to class='system' by this update is now always summary-indexed — stamp its existing
      // nodes post-commit (the provisioning-seam half of the amendment; never fails the update).
      if (promoteSystemMemoryId && published?.systemMemoryId === promoteSystemMemoryId) {
        await backfillMemoryEmbeddings(ctx.db, promoteSystemMemoryId).catch((err) => {
          console.warn('[updateAgent] system memory embedding backfill failed:', err);
        });
      }

      // ── URN sync for an auto-derived system memory.
      // An auto-provisioned system memory's URN is `${agentUrn}-system` (see
      // createAgent). If the agent's URN changes we must move the memory's URN
      // in lockstep — otherwise the stale `${oldUrn}-system` memory keeps the
      // old slug reserved, and re-creating an agent at that slug fails the
      // system-memory URN-reclaim check (#519 review). Only touch a memory whose
      // URN still matches the derived pattern: a wizard-supplied system memory
      // carries its own author-chosen URN we must not rewrite.
      // Post-commit syncs of the agent's system memory (URN, then name). Both
      // write the agent's CURRENT state, read under the memory lock — not this
      // request's values — so two concurrent renames converge on the latest
      // (@codex, PR #1357). See syncSystemMemoryUrn / syncSystemMemoryName.
      const replacedUrn = predecessorUrn ?? agent.urn;
      // Gated on the COMMITTED row's system memory, not the pre-read (@copilot,
      // PR #1357): for a first attach, or a rename racing one, the snapshot has
      // no systemMemoryId and every sync was skipped.
      const committedSystemMemoryId = published?.systemMemoryId ?? agent.systemMemoryId;
      if (committedSystemMemoryId && newUrn !== undefined && newUrn !== replacedUrn) {
        await syncSystemMemoryUrn(ctx.db, {
          agentId: agent.id,
          systemMemoryId: committedSystemMemoryId,
          oldAgentUrn: replacedUrn,
          actor: ctx.userId ?? ctx.clientId ?? null,
        }).catch((err) => {
          console.warn('[updateAgent] system memory URN sync failed:', err);
        });
      }
      if (committedSystemMemoryId && name !== undefined) {
        await syncSystemMemoryName(ctx.db, {
          agentId: agent.id,
          systemMemoryId: committedSystemMemoryId,
          actor: ctx.userId ?? ctx.clientId ?? null,
        }).catch((err) => {
          console.warn('[updateAgent] system memory sync failed:', err);
        });
      }

      return published!;
    },

    deleteAgent: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      // #789 / cor:api:140 — see updateAgent: resolution is not authorization.
      // #1944: an Agent the caller can't read answers as absent.
      const agent = await resolveReadableAgentRef(ctx, ref);
      const { id } = agent;
      await requireAgentAccess(ctx, agent, 'ADMIN');
      // Soft-delete the agent and its owned system memory (if any) in the
      // same pass. System memories are owned by the agent and cannot be
      // detached, so deleting the agent is the only way they get cleaned up.
      //
      // Question containment is checked in the same transaction.
      await withAuthorizedTx(ctx, [
        { kind: 'agent', id },
        ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
        ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
        ...(agent.systemMemoryId ? [{ kind: 'memory' as const, id: agent.systemMemoryId }] : []),
      ], async txCtx => {
        const current = await txCtx.db.agent.findUniqueOrThrow({ where: { id } });
        if (current.organizationId !== agent.organizationId || current.ownerUserId !== agent.ownerUserId ||
            current.systemMemoryId !== agent.systemMemoryId) {
          throw new Error('Agent ownership or system memory changed; retry the deletion');
        }
        await requireAgentAccess(txCtx, current, 'ADMIN');
      }, async tx => {
        await assertNoLiveAgentReferences(tx, id);
        if (agent.systemMemoryId) {
          await assertMemoryMayBeRemoved(tx, agent.systemMemoryId, MEMORY_REMOVAL_OPS.deleteAgent);
        }
        const deletedAt = new Date();
        // #4172 D4 is vacuous on main: assertNoLiveAgentReferences (above) refuses deleting an agent installed in a live App, so a
        // deleted parent never witnesses a derived install there; pinned in resolvers.agentUninstallDeparture4172.test.ts.
        await tx.agent.update({ where: { id }, data: { deletedAt } });
        // #3690 / ruling 0259: any agent delete, soft delete included, is a departure. No FK action fires on a soft delete, so the grants
        // the agent HOLDS end here, after the `agents FOR UPDATE` lock (afterLock below): the grant row lock is the last one.
        await endHeldGrants(tx, 'agent', id, 'AGENT_DELETED');
        if (agent.systemMemoryId) {
          await tx.memory.updateMany({ where: { id: agent.systemMemoryId }, data: { deletedAt } });
          // #5124: the system memory's files go with it, at the same instant.
          await softDeleteMemoryAssets(tx, agent.systemMemoryId, deletedAt);
        }
      }, {
        // An exclusive authority bracket prevents two deleters from upgrading
        // the same SHARE row locks concurrently. Memory precedes Agent, as in
        // publication/attachment; set-base and install/import writers share Agent.
        lockMode: 'exclusive', allowDeletedMemory: true,
        afterLock: async tx => {
          if (agent.systemMemoryId) {
            await tx.$queryRaw`SELECT id FROM memories WHERE id = ${agent.systemMemoryId} FOR UPDATE`;
          }
          await tx.$queryRaw`SELECT id FROM agents WHERE id = ${id} FOR UPDATE`;
        },
      });
      return true;
    },

    /**
     * #1885 (cor:dmo:050:14) — set, change or clear the one base Agent `ref`
     * extends. Whoever manages the child decides (cor:dmo:050:13, ruling 5);
     * `writeAgentBase` decides whether the change is well-formed: the grant,
     * no cycle, the chain cap for the child and every Agent extending it.
     * Managing the base isn't needed, and never conferred: the child's
     * managers change the child, never the base.
     */
    setAgentBase: async (_: unknown, { ref, baseRef }: { ref: string; baseRef?: string | null }, ctx: Context) => {
      // #789 / cor:api:140 — resolution is not authorization. #1944: an
      // Agent the caller can't read answers as absent (the base ref already
      // conceals, in writeAgentBase).
      const agent = await resolveReadableAgentRef(ctx, ref);
      const { id } = agent;
      await requireAgentAccess(ctx, agent, 'ADMIN');
      const baseId = baseRef ? (await resolveAgentRef(ctx.db, baseRef)).id : null;
      await ctx.db.$transaction((tx) =>
        writeAgentBase(tx, {
          childId: id,
          childRef: ref,
          baseId,
          baseRef: baseRef ?? null,
          createdBy: ctx.userId ?? ctx.clientId ?? null,
        }),
      );
      return ctx.db.agent.findUniqueOrThrow({ where: { id }, include: AGENT_INCLUDE });
    },

    /**
     * #1892 (cor:dmo:050:15, :16) — set or clear the Agent's tasks-index and
     * processes-index pointers. An omitted argument leaves its pointer as it
     * is; null clears it. Whoever manages the Agent decides, as for its base
     * (cor:dmo:050:13).
     *
     * PROPOSED (050:15's open "what the pointer may name"): the target must be
     * a live node the caller may read, and nothing more; a node the caller
     * can't read is refused as not found, so the write is no existence oracle.
     */
    setAgentIndexRefs: async (
      _: unknown,
      args: { ref: string; tasksIndexRef?: string | null; processesIndexRef?: string | null },
      ctx: Context,
    ) => {
      // #789 / cor:api:140 — resolution is not authorization. #1944: an
      // Agent the caller can't read answers as absent, as a retired one does.
      const agent = await resolveReadableAgentRef(ctx, args.ref);
      const { id } = agent;
      await requireAgentAccess(ctx, agent, 'ADMIN');
      // Resolve each target to its node and memory; the gates run again below,
      // inside the transaction, on what is current there.
      const resolve = async (ref: string | null | undefined) => {
        if (ref === undefined || ref === null) return ref;
        const { id: nodeId } = await resolveNodeRefForCaller(ctx, ref);
        const node = await ctx.db.node.findFirst({ where: { id: nodeId, deletedAt: null }, select: { memoryId: true } });
        if (!node) throw new NodeNotFoundError(ref);
        return { ref, nodeId, memoryId: node.memoryId };
      };
      const tasks = await resolve(args.tasksIndexRef);
      const processes = await resolve(args.processesIndexRef);
      const targets = [tasks, processes].filter((t): t is { ref: string; nodeId: string; memoryId: string } => !!t);

      // Anne's P2-2 on #1896: authorize and write in one transaction, behind
      // the authority anchors a revoker takes, re-reading the Agent, the
      // caller's roles and each target fresh, so a demotion, an Agent's
      // removal or a target becoming unreadable can't slip between the check
      // and the write.
      return withAuthorizedTx(
        ctx,
        [
          { kind: 'agent', id },
          ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
          ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
          ...targets.map((t) => ({ kind: 'memory' as const, id: t.memoryId })),
        ],
        async (txCtx) => {
          // The agent anchor has already refused a deleted Agent.
          const current = await txCtx.db.agent.findUniqueOrThrow({ where: { id } });
          if (current.organizationId !== agent.organizationId || current.ownerUserId !== agent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the operation');
          }
          await requireAgentAccess(txCtx, current, 'ADMIN');
          for (const t of targets) {
            const [node] = await txCtx.db.$queryRaw<Array<{ memory_id: string }>>`
              SELECT memory_id FROM nodes WHERE id = ${t.nodeId} AND deleted_at IS NULL FOR SHARE`;
            if (!node || node.memory_id !== t.memoryId || !(await canReadMemory(txCtx.db, txCtx, t.memoryId))) {
              throw new NodeNotFoundError(t.ref);
            }
          }
        },
        (tx) => tx.agent.update({
          where: { id },
          data: {
            ...(tasks !== undefined ? { tasksIndexRef: tasks?.nodeId ?? null } : {}),
            ...(processes !== undefined ? { processesIndexRef: processes?.nodeId ?? null } : {}),
            updatedBy: ctx.userId ?? ctx.clientId ?? null,
          },
          include: AGENT_INCLUDE,
        }),
      );
    },

    /**
     * #949 — re-own an Agent's system memory to the Agent's OWN owner.
     *
     * The recovery path for rows that predate the shared owner assertion: a
     * system memory can only ever be created by Agent provisioning, so before
     * this there was nothing to hand `updateAgent(systemMemoryRef:)` and the
     * only fix was to recreate the Agent, move its role nodes, reinstall the
     * App, and retire the old one.
     *
     * PLATFORM ADMIN ONLY, deliberately: the memory to be moved is owned by a
     * DIFFERENT tenant, so neither side's org admin is the right authority —
     * the agent's org admin would be pulling a row out of an org they have no
     * standing in, and the holding org's admin would be handing away a row
     * their own members can currently read. Idempotent: an already-consistent
     * pair is a no-op.
     */
    repairAgentSystemMemory: async (
      _: unknown,
      { agentRef }: { agentRef: string },
      ctx: Context,
    ) => {
      const isPlatformAdmin = ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER');
      // Impersonation sessions are read-only support views (#875) — never a
      // cross-tenant write, whatever the impersonator's own roles say.
      if (!isPlatformAdmin || ctx.impersonation) {
        throw new GraphQLError('Repairing an agent system memory requires a platform administrator.', {
          extensions: { code: 'FORBIDDEN' },
        });
      }
      const { id } = await resolveAgentRef(ctx.db, agentRef);
      const result = await repairAgentSystemMemoryOwner(ctx.db, id, {
        actorId: ctx.userId ?? ctx.clientId ?? null,
      });
      if (result.urnNote) console.warn('[repairAgentSystemMemory]', result.urnNote);
      return ctx.db.agent.findUniqueOrThrow({ where: { id }, include: AGENT_INCLUDE });
    },

    createAgentOrgGrant: async (
      _: unknown,
      { agentRef, orgRef }: { agentRef: string; orgRef: string },
      ctx: Context,
    ) => {
      // #1946: the org gate runs BEFORE the Agent is resolved, so an outsider
      // is refused on the org whatever the ref names. An Agent the org's ADMIN
      // can't read answers exactly as an absent one (no AGENT_NOT_PUBLIC, no
      // agentId); AGENT_NOT_PUBLIC stays for one they can read.
      const { id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgRef);
      await requireOrgRole(ctx, resolvedOrgId, 'ADMIN');
      const agent = await resolveReadableAgentRef(ctx, agentRef);
      const resolvedAgentId = agent.id;
      if (agent.organizationId === resolvedOrgId) {
        throw new GraphQLError(
          'Owner organization has implicit authority for its own Agent and cannot subscribe.',
          { extensions: { code: 'SELF_AGENT_ORG_GRANT' } },
        );
      }
      if (agent.visibility !== 'PUBLIC') {
        throw new GraphQLError('Only PUBLIC agents can be subscribed to by other organizations.', {
          extensions: { code: 'AGENT_NOT_PUBLIC', agentId: resolvedAgentId },
        });
      }

      await withAuthorizedTx(
        ctx,
        [{ kind: 'org', id: resolvedOrgId }, { kind: 'agent', id: resolvedAgentId }],
        (txCtx) => assertMaySubscribeOrgToPublicAgent(txCtx, resolvedOrgId, resolvedAgentId),
        // #4175: the new licence can newly derive-install the agent in the org's Apps; each such install writes its grant requests as
        // pending grants (AgentOrgGrant! carries no report: a stated limit of #4175).
        async (tx, txCtx) => {
          const report = await withLicenceInstallGrantRequests(tx, { orgId: resolvedOrgId, agentId: resolvedAgentId, triggeredByUserId: ctx.userId ?? null },
          () => ensureAgentOrgGrant(tx, resolvedOrgId, resolvedAgentId, {
            createdBy: ctx.userId ?? ctx.clientId ?? null,
          }));
          await collectInstallGrantReport(txCtx, report);
        },
        { afterLock: async (tx) => {
          await tx.$queryRaw`SELECT id FROM agents WHERE id = ${resolvedAgentId} FOR SHARE`;
        } },
      );

      const grant = await ctx.db.agentOrgGrant.findUniqueOrThrow({
        where: { orgId_agentId: { orgId: resolvedOrgId, agentId: resolvedAgentId } },
      });
      if (!isLifecycleActive(grant)) {
        throw new GraphQLError(
          'An AgentOrgGrant already exists for this organization and Agent, but it is not active. A revoked or expired grant is not reactivated by createAgentOrgGrant (cor:dmo:050:07).',
          {
            extensions: {
              code: 'AGENT_ORG_GRANT_INACTIVE',
              orgId: resolvedOrgId,
              agentId: resolvedAgentId,
              revokedAt: grant.revokedAt?.toISOString() ?? null,
              expiresAt: grant.expiresAt?.toISOString() ?? null,
              activatedAt: grant.activatedAt?.toISOString() ?? null,
            },
          },
        );
      }
      return grant;
    },

    revokeAgentOrgGrant: async (
      _: unknown,
      { agentRef, orgRef }: { agentRef: string; orgRef: string },
      ctx: Context,
    ) => {
      const { id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgRef);
      const { id: resolvedAgentId } = await resolveAgentRef(ctx.db, agentRef);
      const agent = await ctx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
      // #1946: an Agent the caller can't read is known to exactly one
      // legitimate revoker, the subscriber org's ADMIN holding a grant row for
      // it (which already names the Agent). Anyone else, or that ADMIN with no
      // grant row, gets the absent answer: no FORBIDDEN, no
      // AGENT_ORG_GRANT_NOT_FOUND, no agentId.
      try {
        await requireReadableAgent(ctx, agent, agentRef);
      } catch (e) {
        if (!(e instanceof AgentNotFoundError)) throw e;
        try {
          await requireOrgRole(ctx, resolvedOrgId, 'ADMIN');
        } catch (gate) {
          if (gate instanceof GraphQLError && gate.extensions?.code === 'FORBIDDEN') throw e;
          throw gate;
        }
        const held = await ctx.db.agentOrgGrant.findUnique({
          where: { orgId_agentId: { orgId: resolvedOrgId, agentId: resolvedAgentId } },
          select: { orgId: true },
        });
        if (!held) throw e;
      }

      await requireAgentOrgGrantRevokeRole(ctx, resolvedOrgId, agent);

      const grant = await withAuthorizedTx(
        ctx,
        [
          { kind: 'org', id: resolvedOrgId },
          { kind: 'agent', id: resolvedAgentId },
          ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
          ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
        ],
        async (txCtx) => {
          const current = await txCtx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
          if (current.organizationId !== agent.organizationId || current.ownerUserId !== agent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the operation');
          }
          await requireAgentOrgGrantRevokeRole(txCtx, resolvedOrgId, current);
        },
        async (tx) => {
          await tx.agentOrgGrant.updateMany({
            where: { orgId: resolvedOrgId, agentId: resolvedAgentId, revokedAt: null },
            data: {
              revokedAt: new Date(), revokedBy: ctx.userId ?? null,
              updatedBy: ctx.userId ?? ctx.clientId ?? null,
            },
          });
          // #4172 (D3): the licence stopped being usable, so an install of this agent in the org's Apps that existed ONLY by derivation
          // through an importing parent is gone. Candidates: the org's live Apps where a parent that imports it is installed.
          const parents = await tx.agentImport.findMany({ where: { importedAgentId: resolvedAgentId }, select: { parentAgentId: true } });
          const candidateApps = new Set<string>();
          for (const { parentAgentId } of parents) {
            for (const appId of await liveAppsWhereInstalled(tx, parentAgentId, resolvedOrgId)) candidateApps.add(appId);
          }
          await endGrantsOfAgentsNoLongerInstalled(
            tx, [...candidateApps].map((appId) => ({ appId, agentId: resolvedAgentId })), ctx.userId ?? null, 'AGENT_LICENSE_REVOKED');
          return tx.agentOrgGrant.findUnique({
            where: { orgId_agentId: { orgId: resolvedOrgId, agentId: resolvedAgentId } },
          });
        },
        { lockMode: 'exclusive', afterLock: async (tx) => {
          await tx.$queryRaw`SELECT id FROM agents WHERE id = ${resolvedAgentId} FOR SHARE`;
        } },
      );
      if (!grant) {
        throw new GraphQLError('AgentOrgGrant not found for this organization and Agent.', {
          extensions: {
            code: 'AGENT_ORG_GRANT_NOT_FOUND',
            orgId: resolvedOrgId,
            agentId: resolvedAgentId,
          },
        });
      }
      return grant;
    },

    publishAgentImport: async (
      _: unknown,
      {
        parentAgentRef,
        importedAgentRef,
        position,
        required,
      }: {
        parentAgentRef: string;
        importedAgentRef: string;
        position: number;
        required?: boolean;
      },
      ctx: Context,
    ) => {
      // #1944: the parent through the read gate FIRST, so an outsider learns
      // nothing about it (an unreadable parent answers as absent) and never
      // reaches the imported ref's lookup.
      const parent = await resolveReadableAgentRef(ctx, parentAgentRef);
      const resolvedParentId = parent.id;
      // Authorization: ADMIN/OWNER of the parent Agent's owning org.
      await requireAgentAccess(ctx, parent, 'ADMIN');
      // #1946: the imported ref only after the parent's gate, and bounded by
      // the import flow's own authority: an imported Agent the parent's manager
      // can neither read nor holds any grant row for (as the parent's org)
      // answers exactly as an absent one, before MultiLevelImportError or
      // MissingGrantError could tell them apart.
      const { id: resolvedImportedId } = await resolveAgentRef(ctx.db, importedAgentRef);
      await requireKnownImportedAgent(ctx, parent, resolvedImportedId, importedAgentRef);

      try {
        return await publishAgentImport(ctx.db, {
          parentAgentId: resolvedParentId,
          importedAgentId: resolvedImportedId,
          position,
          required: required ?? true,
          actorId: ctx.userId ?? null,
        }, ctx);
      } catch (e: unknown) {
        if (
          e instanceof SelfImportError ||
          e instanceof MultiLevelImportError ||
          e instanceof MissingGrantError ||
          e instanceof PositionConflictError
        ) {
          throw new GraphQLError((e as Error).message, {
            extensions: { code: (e as Error).name },
          });
        }
        throw e;
      }
    },

    removeAgentImport: async (
      _: unknown,
      { parentAgentRef, importedAgentRef }: { parentAgentRef: string; importedAgentRef: string },
      ctx: Context,
    ) => {
      // #1944: the parent through the read gate FIRST, as publishAgentImport.
      const parent = await resolveReadableAgentRef(ctx, parentAgentRef);
      const resolvedParentId = parent.id;
      await requireAgentAccess(ctx, parent, 'ADMIN');
      // #1946: idempotent for an imported Agent the manager knows (readable,
      // or already an import edge of this parent); any other answers exactly
      // as an absent one.
      const { id: resolvedImportedId } = await resolveAgentRef(ctx.db, importedAgentRef);
      const edge = await ctx.db.agentImport.findUnique({
        where: { parentAgentId_importedAgentId: { parentAgentId: resolvedParentId, importedAgentId: resolvedImportedId } },
        select: { parentAgentId: true },
      });
      if (!edge) {
        await requireReadableAgent(ctx, await ctx.db.agent.findUnique({ where: { id: resolvedImportedId } }), importedAgentRef);
      }
      // #4172: one authorized transaction, so the edge delete and the grants it ends commit or roll back together.
      // #4318: two removals whose parents were installed into each other's Apps between their fence reads can deadlock
      // (40P01 aborts the whole transaction), so the WHOLE transaction is retried: each attempt re-takes the anchors,
      // re-runs the re-check and re-reads the Apps under its own locks before deciding which grants end (one unit).
      await retryOnDeadlock(() => withAuthorizedTx(
        ctx,
        [
          { kind: 'agent', id: resolvedParentId },
          ...(parent.organizationId ? [{ kind: 'org' as const, id: parent.organizationId }] : []),
          ...(parent.ownerUserId ? [{ kind: 'user' as const, id: parent.ownerUserId }] : []),
        ],
        async (txCtx) => {
          const current = await txCtx.db.agent.findUniqueOrThrow({ where: { id: resolvedParentId } });
          if (current.organizationId !== parent.organizationId || current.ownerUserId !== parent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the operation');
          }
          await requireAgentAccess(txCtx, current, 'ADMIN');
        },
        (tx) => removeAgentImport(tx, resolvedParentId, resolvedImportedId, ctx.userId ?? null),
        { lockMode: 'exclusive' },
      ));
      return true;
    },

    revokeAgentSubscription: async (
      _: unknown,
      { userRef, agentRef }: { userRef: string; agentRef: string },
      ctx: Context,
    ) => {
      // #764: agentRef/userRef accept id / URN / (user) handle / email. Resolve
      // the agent + owner-gate FIRST, then resolve the user. #4142 (S6 chunk F)
      // dropped the deprecated userId/agentId aliases: the refs are required,
      // so agentRef goes through the collapsed single-ref form — its blank-ref
      // BAD_USER_INPUT refusal included.
      // #1944: an Agent the caller can't read answers as absent.
      const agent = await resolveReadableAgentRefArg(ctx, agentRef);
      const resolvedAgentId = agent.id;
      await requireAgentAccess(ctx, agent, 'ADMIN');
      const resolvedUserId = await resolveRequiredUserRef(ctx.db, userRef);

      // #1573: the revoker of the subscription writers (startChat, personal
      // createApp, install). It takes the same [agent, target user] anchors
      // they hold shared, EXCLUSIVE and through the revokedAt write, so a
      // revocation cannot return while a new subscription for this pair is
      // still about to commit. The Agent's owner anchor fences the ADMIN gate.
      const updated = await withAuthorizedTx(
        ctx,
        [
          { kind: 'agent', id: resolvedAgentId },
          { kind: 'user', id: resolvedUserId },
          ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
          ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
        ],
        async (txCtx) => {
          const current = await txCtx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
          if (current.organizationId !== agent.organizationId || current.ownerUserId !== agent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the operation');
          }
          await requireAgentAccess(txCtx, current, 'ADMIN');
        },
        (tx) => tx.agentSubscription.update({
          where: { userId_agentId: { userId: resolvedUserId, agentId: resolvedAgentId } },
          data: {
            revokedAt: new Date(),
            revokedBy: ctx.userId ?? null,
          },
        }),
        { lockMode: 'exclusive' },
      );

      // FR-029: empty per-user Memory at revocation time → hard-delete. The
      // auto-provisioned memory is class='personal' (plaintext USER_ID mode) or
      // 'private' (encrypted SECRET mode, 041/#516); scope by userMemoryOfAgentId
      // so free-standing user memories (agent NULL) never match.
      //
      // #4716: the empty-check and the hard delete are ONE guarded operation
      // (cor:dmo:050:08). The memory row is locked FOR UPDATE before counting —
      // every node writer necessarily takes an FK key-share on that row, so the
      // lock fences them all — and the count is its own statement AFTER the lock
      // wait, so under READ COMMITTED's fresh statement snapshot a node that
      // committed while we waited is seen. A memory that gained a node is not
      // empty and is retained. The predicate stays "no node rows at all" (a
      // soft-deleted node is still data to preserve) and the scope stays as it
      // was. The transaction's isolation is PINNED to READ COMMITTED, not left
      // to the server default: under REPEATABLE READ the count would reuse the
      // pre-wait snapshot and miss the node committed during the lock wait; the
      // cascade's foreign-key check would then see that row and raise 40001, so
      // the node is not lost, but the delete rolls back and the revocation,
      // already committed, surfaces as an error. REPEATABLE READ and SERIALIZABLE
      // both abort this shape where READ COMMITTED re-snapshots (#4806; see the
      // #664 count-then-act refinement).
      await ctx.db.$transaction(async (tx) => {
        const scoped = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM memories
          WHERE user_id = ${resolvedUserId}
            AND user_memory_of_agent_id = ${resolvedAgentId}
            AND class IN ('personal', 'private')
            AND deleted_at IS NULL
          LIMIT 1
          FOR UPDATE`;
        if (scoped.length === 0) return;
        const nodes = await tx.node.count({ where: { memoryId: scoped[0].id } });
        if (nodes === 0) {
          await tx.memory.delete({ where: { id: scoped[0].id } });
        }
      }, {
        timeout: 20_000,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      });

      return updated;
    },

    // ── Multi-user-agent: identity and sessions (App Key auth) ──────

    clearAgentAIConfig: async (_: unknown, { agentRef }: { agentRef: string }, ctx: Context) => {
      // 007-entity-id-or-urn: agentRef may be ID, bare URN, or prefixed URN.
      // #1944: through the read gate, so an unreadable Agent answers as absent.
      const agent = await resolveReadableAgentRef(ctx, agentRef);
      const resolvedAgentId = agent.id;
      await requireAgentAccess(ctx, agent, 'ADMIN');
      // #1882 / cor:dmo:050:13 (R12): a user-owned Agent clear removes every
      // named config, for its owner or a platform admin. Org-owned clears
      // retain the default shim.
      // Re-read roles and ownership under the same authority fences as Agent
      // management; a request-time ADMIN claim must not widen a later delete.
      await withAuthorizedTx(ctx, [
        { kind: 'agent', id: resolvedAgentId },
        ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
        ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
      ], async txCtx => {
        const current = await txCtx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
        if (current.organizationId !== agent.organizationId || current.ownerUserId !== agent.ownerUserId) {
          throw authorizationDenied();
        }
        await requireAgentAccess(txCtx, current, 'ADMIN');
      }, async (tx) => {
        await tx.aiServiceConfig.deleteMany({
          where: {
            agentId: resolvedAgentId,
            ...(agent.ownerUserId !== null ? {} : { name: DEFAULT_AI_CONFIG_NAME }),
          },
        });
      });
      return ctx.db.agent.findUniqueOrThrow({
        where: { id: resolvedAgentId },
        include: AGENT_INCLUDE,
      });
    },

    // ── 036-ai-service-config CRUD ────────────────────────────────────

    createAiServiceConfig: async (
      _: unknown,
      args: {
        ownerType: AiConfigOwnerType;
        ownerRef: string;
        name: string;
        provider: string;
        model: string;
        apiKey?: string | null;
        params?: unknown;
        endpoint?: string | null;
        apiStyle?: string | null;
        enabled?: boolean | null;
      },
      ctx: Context,
    ) => {
      try {
        const { ownerWhere } = await requireAiConfigOwnerAdmin(ctx, args.ownerType, args.ownerRef);
        await assertAiConfigAppOwnerInstalled(ctx.db, ownerWhere.appId);
        assertNoReservedJsonKey({ params: args.params }); // #5733: after the owner gate, before any write
        const name = validateAiConfigName(args.name);
        validateProviderAndParams(args.provider, args.params ?? null);
        validateParamRanges(args.provider, args.params ?? null);
        refuseLegacyBaseUrl(args.params);
        const endpoint = args.endpoint ? validateEndpoint(args.endpoint) : null;
        requireEndpointFor(args.provider, endpoint);
        requireKeyFor({ provider: args.provider, endpoint }, !!args.apiKey, args.ownerType);
        validateApiStyle(args.provider, args.apiStyle);
        // No upsert: a P2002 from the partial unique (owner, name) index is
        // the duplicate-name typed error, not a retry (upsert is not
        // race-safe on the cold path).
        const config = await ctx.db.$transaction(async (tx) => {
          await lockAiConfigAppOwnerInstalled(tx, ownerWhere.appId);
          return tx.aiServiceConfig.create({
          data: {
            ...ownerWhere,
            name,
            provider: args.provider,
            model: args.model,
            ...(args.apiKey
              ? {
                  apiKeyEncrypted: encryptToken(args.apiKey),
                  apiKeyPreview: apiKeyPreviewOf(args.apiKey),
                }
              : {}),
            params:
              args.params === undefined || args.params === null
                ? undefined
                : (args.params as InputJsonValue),
            endpoint,
            apiStyle: args.apiStyle ?? null,
            enabled: args.enabled ?? true,
            createdBy: ctx.userId ?? null,
          },
          });
        });
        return toGqlAiServiceConfig(config);
      } catch (e: unknown) {
        if ((e as { code?: string }).code === 'P2002') {
          // Echo the canonical (trimmed) name the unique index actually saw.
          rethrowAiConfigTyped(new DuplicateAiServiceConfigNameError(args.name.trim()));
        }
        rethrowAiConfigTyped(e);
      }
    },

    updateAiServiceConfig: async (
      _: unknown,
      args: {
        ref: string;
        name?: string | null;
        provider?: string | null;
        model?: string | null;
        apiKey?: string | null;
        params?: unknown;
        endpoint?: string | null;
        apiStyle?: string | null;
        enabled?: boolean | null;
      },
      ctx: Context,
    ) => {
      try {
        const existing = await loadAiConfigByRef(ctx, args.ref);
        const owner = aiConfigOwnerOf(existing);
        const { ownerWhere: updateOwnerWhere } = await requireAiConfigOwnerAdmin(ctx, owner.ownerType, owner.ownerId);
        await assertAiConfigAppOwnerInstalled(ctx.db, updateOwnerWhere.appId);
        assertNoReservedJsonKey({ params: args.params }); // #5733: after the owner gate, before any write
        if (args.params !== undefined) refuseLegacyBaseUrl(args.params);
        // Omitted = unchanged; null or '' = clear back to the provider default.
        const endpoint =
          args.endpoint === undefined ? undefined : args.endpoint ? validateEndpoint(args.endpoint) : null;
        // The RESULTING config, judged against a base row: a provider change
        // must not strand a style, and the endpoint and key the result needs
        // must be there.
        const judge = (base: typeof existing) => {
          const provider = args.provider ?? base.provider;
          const params = args.params === undefined ? base.params : args.params;
          validateProviderAndParams(provider, params ?? null);
          // #1417: known provider ranges bind what this write sets; a row it
          // leaves alone (no params, same provider) is not re-judged.
          if (args.params !== undefined || args.provider != null) validateParamRanges(provider, params ?? null);
          validateApiStyle(provider, args.apiStyle === undefined ? base.apiStyle : args.apiStyle);
          const resultingEndpoint = endpoint === undefined ? base.endpoint : endpoint;
          requireEndpointFor(provider, resultingEndpoint);
          requireKeyFor(
            { provider, endpoint: resultingEndpoint },
            args.apiKey === undefined ? !!base.apiKeyEncrypted : !!args.apiKey,
            owner.ownerType,
          );
          return provider;
        };
        judge(existing);
        // …and again on the LOCKED row, in the write's transaction (#1380 /
        // #1389 review): a concurrent edit between the read above and this
        // write can't leave a config the write-time rules refuse, including a
        // provider/style pair neither of two racing updates judged.
        const config = await ctx.db.$transaction(async (tx) => {
          await lockAiConfigAppOwnerInstalled(tx, updateOwnerWhere.appId);
          const cur = await lockAiServiceConfig(tx, existing.id);
          if (!cur) throw new AiServiceConfigNotFoundError(args.ref);
          const provider = judge(cur);
          return tx.aiServiceConfig.update({
          where: { id: existing.id },
          data: {
            ...(args.name != null ? { name: validateAiConfigName(args.name) } : {}),
            provider,
            ...(args.model != null ? { model: args.model } : {}),
            ...apiKeyWriteFields(args.apiKey),
            ...(args.params === undefined
              ? {}
              : { params: args.params === null ? Prisma.DbNull : (args.params as InputJsonValue) }),
            ...(endpoint === undefined ? {} : { endpoint }),
            ...(args.apiStyle === undefined ? {} : { apiStyle: args.apiStyle }),
            ...(args.enabled == null ? {} : { enabled: args.enabled }),
            updatedBy: ctx.userId ?? null,
          },
          });
        });
        return toGqlAiServiceConfig(config);
      } catch (e: unknown) {
        if ((e as { code?: string }).code === 'P2002') {
          // P2002 here can only come from renaming onto a conflict, so
          // args.name is set; trim to match the canonical stored form.
          rethrowAiConfigTyped(new DuplicateAiServiceConfigNameError((args.name ?? '').trim()));
        }
        rethrowAiConfigTyped(e);
      }
    },

    testAiServiceConfig: async (
      _: unknown,
      { ref, override, chatProbe }: { ref: string; override?: AiConfigTestOverride | null; chatProbe?: boolean | null },
      ctx: Context,
    ) => {
      try {
        // #5280: a URN resolves behind the config's own gate first (an unreadable one is not-found), an id is passed through
        // and judged by the test's gate, which already answers an unmanageable id as a missing one.
        const id = isAiConfigUrnRef(ref) ? (await loadAiConfigByRef(ctx, ref)).id : ref;
        return await testAiServiceConfig(ctx, id, override ?? {}, undefined, chatProbe === true);
      } catch (e) {
        rethrowAiConfigTyped(e);
      }
    },

    deleteAiServiceConfig: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      try {
        const existing = await loadAiConfigByRef(ctx, ref);
        const owner = aiConfigOwnerOf(existing);
        const { ownerWhere } = await requireAiConfigOwnerAdmin(ctx, owner.ownerType, owner.ownerId);
        await ctx.db.$transaction(async (tx) => {
          await lockAiConfigAppOwnerInstalled(tx, ownerWhere.appId);
          await tx.aiServiceConfig.delete({ where: { id: existing.id } });
        });
        return true;
      } catch (e) {
        rethrowAiConfigTyped(e);
      }
    },

    // ── Chatbot revisions ─────────────────────────────────────────────

};

/**
 * #5280: the config an update or delete names, by id or `hrn:aiconf:` URN. An id is a primary-key read, as before; the
 * caller's gate runs next, unchanged. A URN is guessable (`default`), so it reads through `readAiServiceConfigByUrn`: a
 * config the caller may not manage answers exactly as one that does not exist (V63). Either miss is
 * AiServiceConfigNotFoundError.
 */
async function loadAiConfigByRef(ctx: Context, ref: string) {
  const config = isAiConfigUrnRef(ref)
    ? await readAiServiceConfigByUrn(ctx, ref)
    : await ctx.db.aiServiceConfig.findUnique({ where: { id: ref } });
  if (!config) throw new AiServiceConfigNotFoundError(ref);
  return config;
}

async function requireAgentOrgGrantRevokeRole(
  ctx: Context,
  subscriberOrgId: string,
  agentOwner: { organizationId: string | null; ownerUserId: string | null },
): Promise<void> {
  try {
    await requireOrgRole(ctx, subscriberOrgId, 'ADMIN');
    return;
  } catch (subscriberErr) {
    try {
      await requireAgentAccess(ctx, agentOwner, 'ADMIN');
      return;
    } catch {
      throw subscriberErr;
    }
  }
}
