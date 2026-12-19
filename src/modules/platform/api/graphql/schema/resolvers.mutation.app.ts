import { validateChatLimitSettings } from '../../../lib/chatTurnLimits.js';
import { requireAppLifecycleAccess, requireAppManageAccess } from './appManageAccess.js';
import { appDeleteAnchors, requireAppDeleteAccess } from './appDeleteAccess.js';
import { softDeleteChatToolConnections, dispatchChatToolTeardown, type ChatToolTeardown } from '../../../lib/chatToolTeardown.js';
import { requireOwnerHeadroom } from '../../../../auth/lib/ownerLimits/gate.js';
import { endHeldGrants } from '../../../lib/grants/departure.js';
import { markNewInstallPayload } from './installationPayload.js';
import { clearInstallGrantReport, collectInstallGrantReport, writeInstallGrantRequests, type InstallGrantReportContext } from '../../../lib/grants/installRequests.js';
import { requireInstructedAct, sameActPrincipal, type StaffActAdmission } from '../../../lib/auth/instructedAct.js';
import type { ActInstruction, ActAdmission } from '../../../../core/lib/auth/actInstruction.js';
import { readActInstruction } from './resolvers.instruction.js';
import { lockStaffingAct } from '../../../lib/auth/staffingAct.js';
import { assertPositiveSessionTimeout } from '../../../lib/sessionTimeout.js';
import { appendMemberRemovedEvent, appendMemberSetEvent, appendStaffingInstructionClaim, staffingActActor, staffingInstruction, eventActor } from '../../../../proj/lib/agentTasks/events.js';
import { Prisma, type PrismaClient } from '../../../../../generated/prisma/index.js';
import { appKeyCaller } from '../../../lib/appKeyScopes/scopes.js';
// `team`'s record of an App key's call, asked through `platform`'s slot `hostKeys` (`platform/needs.ts`).
import { recordedKeyCall } from '../../../lib/hostKeyNeeds.js';
import { loadOfferedMemberRoles } from '../../../lib/memberRoles.js';
import { requireAppKeyIssuer, lockAppKeyManagerMemberships, newAppKeyMaterial, createAppKeyRow } from './appKeyManagement.js';
import { detachAppOwnerMemories } from '../../../controller/operations/detachAppOwnerMemories.js';
// appMutations — extracted from resolvers.ts Mutation (split step 2). No behavior change.
import {
  createHash,
  randomBytes,
} from 'crypto';
import { generateId } from '../../../../../shared/lib/id.js';
import { recordSecretEvent, secretActorOf } from '../../../lib/secrets/appSecrets.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import {
  DEFAULT_AI_CONFIG_NAME,
  apiKeyWriteFields,
  apiKeyPreviewOf,
  AiServiceConfigNotFoundError,
  lockAiServiceConfig,
  validateProviderAndParams,
} from '../../../lib/aiConfig.js';
import {
  APP_KEY_PREFIX,
  USER_API_KEY_LABEL_MAX_LEN,
  oauthSurfaceRefusal,
  oauthSurfaceRefusalMessage,
  hashAppKey,
  mintUserApiKeyInTx,
} from '../../../../auth/middleware/auth.js';
import { ensureAgentOrgGrant } from '../../../controller/operations/ensureAgentOrgGrant.js';
import { planOrgAgentInstallGrant } from '../../../lib/auth/orgAgentInstallLicense.js';
import { ensureAgentSubscription } from '../../../controller/operations/ensureAgentSubscription.js';
import { requireSubscriptionNotRevoked } from '../../../lib/auth/revokedAgentSubscription.js';
import { normalizeHandleOrNull } from '../../../../auth/lib/userHandle.js';
import {
  ensureAppMember,
  InvalidRoleError,
  MaxMembersExceededError,
  OrphanAppError,
  OwnerNotOrgMemberError,
} from '../../../controller/operations/ensureAppMember.js';
import {
  joinApp,
  SelfJoinNotAllowedError,
  AppUninstalledError,
} from '../../../controller/operations/joinApp.js';
import { AgentNotFoundError, AmbiguousLegacyUrnError, AppNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { endCredentialsHolderMayNotHold } from '../../../lib/workerSessionCredential.js';
import { leaveApp } from '../../../controller/operations/leaveApp.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { deriveSlugFromName } from '../../../../../shared/lib/urn.js';
import { derivedSlugBase, isUrnUniqueViolationOf, nextFreeDerivedSlug, retryDerivedSlugRace } from '../../../../core/lib/derivedSlug.js';
import { appTakenAmong } from '../../../lib/derivedSlugProbes.js';
import { parsePolicyLink } from '@hadron-memory/access-control';
import { GraphQLError } from 'graphql';
import { uninstallApp, reinstallApp, locateForDelete } from './appInstallState.js';
import { requireUpdateAppTarget } from './appUpdateAccess.js';
import { assertTeamDarkWindow } from '../../../lib/appTeamDarkWindow.js';
import {
  type AppType,
  type AppMembershipRole,
} from '../../../../../generated/prisma/index.js';
import {
  type Context,
  requireOrgRole,
  requireOwnerOrOrgRole,
  resolveRequiredUserRef,
  APP_INCLUDE,
  requireReadableAgent,
  assertNameNotBlank,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { lockAiConfigAppOwnerInstalled, rethrowAiConfigTyped } from './resolvers.helpers.aiConfig.js';
import { resolveRequiredAppRef, assertAppNotUninstalled } from './resolvers.helpers.app.js';
import { installAgentIntoAppCore, uninstallAgentFromAppCore, requirePersonalAppAgentInstall } from './resolvers.helpers.agentInstall.js';
import { findOrCreateAppClassMemory } from './chat-scope.js';
// Spec 049 Phase 4 — the App's default Channel, created with the App.
import { ensureDefaultChannelForApp } from '../../../lib/channels.js';
import { recordUrnRename } from '../../../../core/lib/urnAlias.js';
import { MEMORY_REMOVAL_OPS, assertMemoriesMayBeRemoved } from '../../../../core/lib/memoryRemoval.js';
import { requireEndpointFor, requireKeyFor } from '../../../lib/aiEndpoint.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { managesApp, managesOnlyByPlatformRole } from '../../../lib/auth/appManagement.js';
import { isRefusedPrincipal } from './resolvers.appViewerManages.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { admitAppManagement, lockInstructedActRows, callerIsWorkerSession } from './resolvers.instruction.js';
import { appendCredentialInstructionEvent } from '../../../../proj/lib/agentTasks/events.js';
import { lockWorkersForAssignment } from '../../../lib/agentTasks/workerLock.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { requirePersonAsThemselves } from '../../../../auth/lib/auth/personAsThemselves.js';
import { forbiddenError } from '../../../../../shared/lib/refusals.js';
import { ensureProjectZero } from '../../../../proj/lib/agentTasks/projectZero.js';
import { isId as isEntityId } from '../../../../../shared/lib/entityRef/shape.js';

/**
 * #3474 (cor:acl:040:07 S7): an App's policy link is exactly `{ allow: string[] }`, or null, or left out. `parsePolicyLink`
 * reads `allow` and ignores the rest, and the mutations store what the caller sent, so this also takes the own keys. It
 * counts own keys, so a name `Object.prototype` has isn't mistaken for an allowed one, and JSON's own `__proto__` is seen
 * (Prisma would drop that key without saying so). A null prototype is what the JSON scalar builds from an inline literal.
 * The refusal is fixed text: it names no key and no value. Callers run this after their own gate and before any write.
 */
function assertAppPolicyShape(policy: unknown): void {
  if (policy === undefined || policy === null) return;
  const prototype = typeof policy === 'object' ? Object.getPrototypeOf(policy) : undefined;
  const plain = prototype === Object.prototype || prototype === null;
  // One own key on a plain object, and the parser found `allow` on it: that key is `allow`.
  if (parsePolicyLink(policy) == null || !plain || Reflect.ownKeys(policy as object).length !== 1) {
    throw new GraphQLError('policy must be { allow: string[] } or null.', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

/**
 * cor:aut:010:02 rule 9: revoke one of `userId`'s keys and every recorded descendant, returning the ids it revoked
 * (sorted). Run under the user's exclusive authority anchor, which serializes the traversal with every mint: a mint
 * that wins is in this subtree, one that waits rechecks its now-revoked credential. Each existing revokedAt is kept.
 * UNION (not UNION ALL) also ends on a corrupt cycle. Unknown legacy ancestry stays unknown; nothing is inferred.
 * Shared by revokeUserApiKey and (#2659) deleteUserApiKey.
 */
async function revokeUserKeySubtree(tx: Prisma.TransactionClient, userId: string, id: string): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE subtree AS (
      SELECT id FROM user_api_keys WHERE id = ${id} AND user_id = ${userId}
      UNION
      SELECT child.id FROM user_api_keys child
      JOIN subtree parent ON child.minted_by_key_id = parent.id
      WHERE child.user_id = ${userId}
    )
    UPDATE user_api_keys SET revoked_at = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE id IN (SELECT id FROM subtree) AND revoked_at IS NULL
    RETURNING id`;
  return rows.map((r) => r.id).sort();
}

/**
 * #974 / cor:agt:020:02: a soft-deleted App keeps reserving its workers'
 * names FOREVER — history (PR trailers, chat archives) references them, and
 * `Worker.appId` is onDelete: Cascade, so hard-deleting the tombstone would
 * silently take the castings with it and recycle their names. Every
 * tombstone-reclaim path must refuse instead when castings exist.
 */
async function assertNoWorkers(
  db: Context['db'],
  appId: string,
  appUrn: string,
  action: 'reclaim',
): Promise<void> {
  const workers = await db.worker.count({ where: { appId } });
  if (workers > 0) {
    throw new GraphQLError(
      `Cannot ${action} the URN "${appUrn}": the deleted App holding it still has ${workers} worker casting(s), whose names are permanently reserved (cor:agt:020:02).`,
      { extensions: { code: 'WORKER_NAMES_RESERVED', appId, workers } },
    );
  }
}

/**
 * #2044, R29 (Holger 2026-10-18): reclaiming an App's URN hard-deletes the soft-deleted App
 * holder, and `Memory.appId` cascades. Ruling A keeps an App's install memories when the App
 * is deleted ("org admins delete them by hand"), so the hard path is REFUSED while any
 * remain, never silently completed. The App row is locked first, in the transaction that
 * deletes it, so the count and the delete serialise against a creation (which holds the same
 * row shared and refuses a deleted App).
 */
async function assertNoInstallMemories(
  tx: Prisma.TransactionClient,
  appId: string,
  appUrn: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM apps WHERE id = ${appId} FOR UPDATE`;
  const remaining = await tx.memory.count({
    where: { appId, class: 'system', isInstallMemory: true, deletedAt: null },
  });
  if (remaining > 0) {
    throw new GraphQLError(
      `Cannot reclaim the URN "${appUrn}": the deleted App holding it still has ${remaining} install memor${remaining === 1 ? 'y' : 'ies'}, which are kept when an App is deleted. Whoever manages the App deletes them first (deleteMemory).`,
      { extensions: { code: 'INSTALL_MEMORIES_REMAIN', appId, installMemories: remaining } },
    );
  }
}

/**
 * Can the caller manage this App's members? The role logic is `managesApp`'s
 * (user-owner, org ADMIN/OWNER, platform ADMIN/OWNER for an ORG-owned App only,
 * an owner-role AppMember; spec 047 blocker 3), so it has one source. On top of
 * it, a principal that is not the direct user is refused whatever its role: an
 * impersonation, a run principal, an ambiguous actor, a refused session binding
 * (#2448). The worker mechanism is decided separately by admitMemberAct (#3308); this predicate still decides the holder's right. Shared by ensureAppMember + removeAppMember
 * and evaluated BEFORE the target user is resolved, so a non-authorized caller
 * can't turn user-ref resolution into an existence oracle (#816 review).
 */
export async function callerManagesAppMembers(
  ctx: Context,
  app: { ownerUserId: string | null; organizationId: string | null },
  resolvedAppId: string,
): Promise<boolean> {
  if (isRefusedPrincipal(ctx)) return false;
  return managesApp(ctx, { id: resolvedAppId, organizationId: app.organizationId, ownerUserId: app.ownerUserId }, 'manage');
}

/** #3308: mechanism before user lookup; the original manager/self-leave predicate remains separate. */
async function admitMemberAct(
  ctx: Context,
  scope: { id: string; organizationId: string | null; ownerUserId: string | null },
  instruction: ActInstruction | null | undefined,
  refuse: () => Error,
  expected?: StaffActAdmission,
  lock = false,
): Promise<StaffActAdmission> {
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: scope.id } });
  if (app.organizationId !== scope.organizationId || app.ownerUserId !== scope.ownerUserId) {
    throw new Error('App ownership changed; retry member management');
  }
  const admission = await requireInstructedAct(ctx, app.id, instruction, async () => true, readActInstruction, refuse,
    { name: 'app.members', lock });
  if (expected && !sameActPrincipal(expected, admission)) throw refuse();
  return admission;
}

/**
 * #951 — provision an App's `class='app'` shared memory for its founding
 * Agent, at App-create time. Idempotent (find-or-create on the derived URN),
 * and deliberately BEST-EFFORT: the App row is already committed by the time
 * we get here, the lazy provisioners on the chat paths remain, and an App
 * without its shared memory is exactly the pre-#951 state — so a failure is
 * logged, not raised.
 *
 * `actingUserId` may be absent for a platform-admin caller (createApp guards
 * its member grant the same way), in which case provisioning is skipped: the
 * memory's `createdBy` wants a real user, and the first post will provision it.
 *
 * No Agent can decline it (#6388, cor:dmo:060:14): the former
 * `memoryProvisioning.appMemory` declaration is removed, and a legacy value in
 * the column is ignored, so a new App is usable at once.
 */
async function provisionAppSharedMemory(
  ctx: Context,
  app: { id: string; urn: string; name: string; organizationId: string | null; ownerUserId: string | null },
  agentId: string,
): Promise<void> {
  if (!ctx.userId) return;
  try {
    const agent = await ctx.db.agent.findUniqueOrThrow({
      where: { id: agentId },
      select: { urn: true, name: true },
    });
    await findOrCreateAppClassMemory({
      appId: app.id,
      appUrn: app.urn,
      appName: app.name,
      agentId,
      agentUrn: agent.urn,
      agentName: agent.name,
      organizationId: app.organizationId,
      ownerUserId: app.ownerUserId,
      actingUserId: ctx.userId,
      db: ctx.db,
    });
  } catch (err) {
    console.warn('[createApp] app-class memory provisioning failed:', err);
  }
}



async function removeAppMemberWithAdmission(
  _: unknown,
  { appRef, userRef, instruction }: {
    appRef: string;
    userRef: string;
    instruction?: ActInstruction | null;
  },
  ctx: Context,
  expectedAdmission?: StaffActAdmission,
): Promise<boolean> {
  // #764 + #816 review: appRef/userRef accept id / URN / (user) handle /
  // email. #4142 (S6 chunk F) dropped the deprecated appId/userId aliases:
  // the refs are required. Evaluate the ROLE gate BEFORE resolving the
  // target user, so an unauthorized caller can't turn user resolution into
  // an existence oracle. A role-authorized caller may remove anyone; everyone else may
  // remove ONLY themselves — and a self-only caller's target resolution
  // maps any miss to the same Forbidden, with the resolved id required to
  // be the caller, so an unknown handle/email is indistinguishable from a
  // real user they can't remove.
  const resolvedAppId = await resolveRequiredAppRef(ctx.db, appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
  const forbidRemove = () =>
    forbiddenError('Forbidden: only org admins, App owners, or the user themselves can remove members');

  // #2448: a principal that is not the direct user is refused outright, the
  // self-leave arm included, and before the target is resolved.
  if (isRefusedPrincipal(ctx)) throw forbidRemove();
  const initial = await admitMemberAct(ctx, app, instruction, forbidRemove, expectedAdmission);
  let admission = initial;
  const authorizedByRole = await callerManagesAppMembers(ctx, app, resolvedAppId);
  let resolvedUserId: string;
  if (authorizedByRole) {
    resolvedUserId = await resolveRequiredUserRef(ctx.db, userRef);
  } else {
    resolvedUserId = await resolveRequiredUserRef(ctx.db, userRef).catch(
      (e: unknown) => {
        if (e instanceof GraphQLError && e.extensions?.code === 'NOT_FOUND') throw forbidRemove();
        throw e;
      },
    );
    if (resolvedUserId !== ctx.userId) throw forbidRemove();
  }

  await withAuthorizedTx(
    ctx,
    [
      { kind: 'app', id: resolvedAppId }, { kind: 'user', id: resolvedUserId },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ],
    async (txCtx) => {
      const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
      if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
        throw new Error('App ownership changed; retry member management');
      }
      if (isRefusedPrincipal(txCtx)) throw forbidRemove();
      admission = await admitMemberAct(txCtx, app, instruction, forbidRemove, initial, true);
      if (!(await callerManagesAppMembers(txCtx, current, resolvedAppId)) && resolvedUserId !== txCtx.userId) {
        throw forbidRemove();
      }
    },
    async (tx) => {
      // The row is held FOR UPDATE by afterLock, so the role read here is the one deleted.
      const existing = await tx.appMember.findUnique({
        where: { appId_userId: { appId: resolvedAppId, userId: resolvedUserId } },
        select: { role: true },
      });
      const { count } = await tx.appMember.deleteMany({ where: { appId: resolvedAppId, userId: resolvedUserId } });
      // #2766: an idempotent no-op (no row) records nothing.
      if (count > 0 && existing) {
        await appendMemberRemovedEvent(tx, { appId: resolvedAppId, actor: staffingActActor(admission), userId: resolvedUserId, role: existing.role, instruction: staffingInstruction(admission) });
      } else {
        await appendStaffingInstructionClaim(tx, { appId: resolvedAppId, admission, operation: 'member.remove', userId: resolvedUserId });
      }
      // #1880 S2b: the membership may have been the person's last standing to hold a worker here.
      if (count > 0) await endCredentialsHolderMayNotHold(tx, resolvedUserId, { appId: resolvedAppId });
    },
    // READ COMMITTED: endCredentialsHolderMayNotHold must see what committed while this waited.
    { lockMode: 'exclusive', isolationLevel: 'ReadCommitted', afterLock: async (tx) => {
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${resolvedAppId} FOR SHARE`;
      await lockStaffingAct(tx, app, initial, ctx.sessionId);
      await tx.$queryRaw`
        SELECT user_id FROM app_members
        WHERE app_id = ${resolvedAppId} AND user_id = ${resolvedUserId} FOR UPDATE`;
    } },
  );
  return true;
}

/** The App a cascade reuses for a dependency Agent in an organization (one per pair). The headroom pre-count (#5016) and the install loop read it through here, so the two cannot drift. */
async function findExistingDependencyApp(db: Context['db'], organizationId: string, agentId: string) {
  return db.app.findFirst({
    where: { organizationId, appAgents: { some: { agentId } }, deletedAt: null },
    select: { id: true },
  });
}

export const appMutations = {
    regenerateAppKey: async (_: unknown, { appRef }: { appRef: string }, ctx: Context) => {
      // 007-entity-id-or-urn: appRef may be ID, bare URN, or prefixed URN.
      const { id: resolvedId } = await resolveAppRef(ctx.db, appRef);
      const existing = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedId } });
      // #1744 / cor:dmo:050:05: rotation is one revoke plus mint. #3277: person-only (cor:dmo:050:12, ruling 0098 A).
      await requireAppKeyIssuer(ctx, existing, 'app-key.rotate');
      const rawKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
      const keyHash = createHash('sha256').update(rawKey).digest('hex');
      return withAuthorizedTx(
        ctx,
        [{ kind: 'app', id: resolvedId }, ...(existing.organizationId
          ? [{ kind: 'org' as const, id: existing.organizationId }]
          : [{ kind: 'user' as const, id: existing.ownerUserId! }])],
        async (txCtx) => {
          const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedId } });
          if (current.organizationId !== existing.organizationId || current.ownerUserId !== existing.ownerUserId) {
            throw new Error('App ownership changed; retry key regeneration');
          }
          await requireAppKeyIssuer(txCtx, current, 'app-key.rotate');
        },
        async (tx) => {
          // Revocation and replacement are one atomic authority change.
          await tx.appKey.updateMany({
            where: { appId: resolvedId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
          await tx.appKey.create({
            data: {
              id: generateId(),
              appId: resolvedId,
              keyHash,
              keyPreview: rawKey.slice(-4),
              label: 'Regenerated key',
              createdBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null,
            },
          });
          const fresh = await tx.app.findUniqueOrThrow({
            where: { id: resolvedId }, include: APP_INCLUDE,
          });
          return { app: fresh, rawKey };
        },
        { lockMode: 'exclusive', afterLock: async (tx) => {
          await lockAppKeyManagerMemberships(tx, ctx, existing);
        } },
      );
    },

    createApp: async (
      _: unknown,
      {
        orgRef,
        agentRef,
        name,
        urn,
        appType,
        role, // accepted and ignored (#4464)
        description,
        agentTools,
        aiProvider,
        aiModel,
        aiApiKey,
        expiresAt,
        surfaces,
        trainingMode,
        installOptional,
        // App-original fields
        createUserPermission,
        identifyUserMethod,
        sessionTimeoutSeconds,
        anonymousTtlDays,
        policy,
      }: {
        orgRef?: string | null;
        agentRef: string;
        name: string;
        urn?: string;
        appType?: AppType;
        role?: AppMembershipRole;
        description?: string;
        agentTools?: string[];
        aiProvider?: string;
        aiModel?: string;
        aiApiKey?: string;
        expiresAt?: string;
        surfaces?: string[];
        trainingMode?: boolean;
        installOptional?: string[];
        createUserPermission?: 'DENY' | 'EXPLICIT' | 'IMPLICIT';
        identifyUserMethod?: 'USER_ID' | 'SECRET';
        sessionTimeoutSeconds?: number;
        anonymousTtlDays?: number;
        // App-layer action-policy link (cor:acl:040:02). Null or omitted = no restriction.
        policy?: unknown;
      },
      ctx: InstallGrantReportContext,
    ) => {
      // spec 047: an App is owned by EXACTLY ONE of an org or a user. `orgId`
      // present ⇒ org-owned (org ADMIN); `orgId` omitted ⇒ user-owned by the
      // caller, namespaced under their `@<handle>`. An EMPTY-STRING orgId is a
      // malformed request, not a personal-create signal — reject it so a client
      // bug can't silently bypass org resolution + the ADMIN gate.
      if (orgRef !== undefined && orgRef !== null && orgRef.trim() === '') {
        throw new GraphQLError('orgRef must be a non-empty organization ID or URN — omit it entirely to create a personal App.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      // The legacy AI arguments are validated BEFORE any write (#1389 review):
      // refusing them after the App, its memory and its Channel exist would
      // leave a half-made App behind and a URN a retry collides with.
      if (aiProvider && aiModel) {
        try {
          validateProviderAndParams(aiProvider, null);
          // The legacy args carry no endpoint (#1373): openai-compatible needs one.
          requireEndpointFor(aiProvider, null);
          requireKeyFor({ provider: aiProvider, endpoint: null }, !!aiApiKey, 'APP');
        } catch (e) {
          rethrowAiConfigTyped(e);
        }
      }
      let resolvedOrgId: string | null = null;
      let ownerUserId: string | null = null;
      let namespace: string;
      if (orgRef) {
        // 007-entity-id-or-urn: orgRef may be ID, bare URN, or prefixed URN.
        const { id } = await resolveOrgRef(ctx.db, orgRef);
        await requireOrgRole(ctx, id, 'ADMIN');
        const org = await ctx.db.organization.findUniqueOrThrow({ where: { id }, select: { urn: true } });
        resolvedOrgId = id;
        namespace = org.urn;
      } else {
        if (!ctx.userId) {
          throw new GraphQLError('Creating a personal App requires an authenticated user.', { extensions: { code: 'UNAUTHENTICATED' } });
        }
        const user = await ctx.db.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { handle: true } });
        const handle = normalizeHandleOrNull(user.handle);
        if (!handle) {
          throw new GraphQLError('Your account needs a valid handle before you can create a personal App. Set one in your profile.', { extensions: { code: 'BAD_USER_INPUT' } });
        }
        ownerUserId = ctx.userId;
        // #697 v2: user-owned root is the BARE handle — no `@` sigil (see the
        // createAgent note). Emission strips the sigil, so a stored
        // `@handle:slug` couldn't be resolved from the emitted bare URN.
        namespace = handle;
      }
      // #2403: after the org ADMIN / authenticated-user gate, before any write or agent lookup.
      assertPositiveSessionTimeout(sessionTimeoutSeconds);
      // The same shape check as updateApp, under this mutation's own gate above.
      assertAppPolicyShape(policy);
      // URN format matches memories and agents: "{namespace}:{slug}" — the
      // namespace is an org domain OR the bare user handle for a user-owned App.
      // #574: shared slugify.
      //
      // #5203 S3: with no `urn` supplied the slug is DERIVED from the name and never refuses the create
      // (hrn:node:hadronmemory.com:specs:cor:urn:010:01). It skips a reserved word and any App row holding the URN on
      // the active index (`uninstalled_at IS NULL`, the scope of apps_urn_active_uniq), live or deleted, so a deleted
      // holder is not reclaimed. A supplied `urn` keeps today's answers below.
      // #5300: the probe is one query per batch of candidates, and the App's own transaction runs again under the next
      // free slug when it loses the race for a derived one (retryDerivedSlugRace below). Not reclaiming a deleted holder
      // is the #5203 gate's choice (section 3), not spec text.
      if (urn == null) assertNameNotBlank(name, 'App');
      const derived = urn == null;
      const mintAppUrn = async () => `${namespace}:${derived
        ? await nextFreeDerivedSlug(derivedSlugBase(name), appTakenAmong(ctx.db, namespace))
        : deriveSlugFromName(urn!)}`;
      let appUrn = derived ? '' : await mintAppUrn();
      // The one refusal of a supplied URN an active App holds, from the pre-check below or (#6081) from the insert when the
      // holder committed after that read: one builder, so the two answers are byte-equal. A supplied URN is never re-minted.
      // #6188: coded APP_URN_TAKEN with the taken URN in its extensions, as AGENT_URN_TAKEN is (cor:urn:010:02's Agent
      // precedent), so a client tells it from any other conflict without matching the message, which is kept as it was.
      // The URN is the one the caller's request names, never a holder field.
      const suppliedUrnConflict = () => new GraphQLError(`An app with URN "${appUrn}" already exists`, {
        extensions: { code: 'APP_URN_TAKEN', urn: appUrn },
      });

      // 009-install-agent-flow: agentRef is required (typeDef gate). Resolve the
      // Agent (resolveAgentRef rejects soft-deleted Agents).
      const { id: resolvedAgentId } = await resolveAgentRef(ctx.db, agentRef);
      let selectedImports: Array<{ importedAgentId: string }> = [];
      // #1573: the personal path licenses the install with the owner's
      // subscription, written inside the anchored App-creation transaction.
      let personalSubscription = false;
      let personalAgentOrgId: string | null = null;
      let txAutoGrantIds: string[] = [];
      if (resolvedOrgId) {
        // Conceal an unlicensed foreign parent before resolving caller-supplied
        // optional refs. Their lookup errors must not reveal that it exists.
        const autoGrantIds: string[] = [];
        if (await planOrgAgentInstallGrant(ctx.db, resolvedOrgId, resolvedAgentId, agentRef)) {
          autoGrantIds.push(resolvedAgentId);
        }
        // Resolve the full install set before any grant/App write. A required
        // or opted-in dependency may belong to another org even when the
        // parent Agent is ours; checking it after app.create left a partial
        // install when its license was missing.
        const imports = await ctx.db.agentImport.findMany({
          where: { parentAgentId: resolvedAgentId },
          orderBy: { position: 'asc' },
          select: { importedAgentId: true, required: true },
        });
        // #1946: an optional ref must name one of the parent's imports. One
        // that resolves to any other Agent used to be dropped silently, so the
        // App got created: a successful probe of the ref. It now refuses
        // exactly as an absent ref does, and nothing is created either way.
        const importIds = new Set(imports.map((imp) => imp.importedAgentId));
        const optionalIds = new Set<string>();
        for (const ref of installOptional ?? []) {
          const { id } = await resolveAgentRef(ctx.db, ref);
          if (!importIds.has(id)) throw new AgentNotFoundError(ref);
          optionalIds.add(id);
        }
        selectedImports = imports.filter((imp) => imp.required || optionalIds.has(imp.importedAgentId));

        for (const imp of selectedImports) {
          if (await planOrgAgentInstallGrant(ctx.db, resolvedOrgId, imp.importedAgentId, agentRef, true)) {
            autoGrantIds.push(imp.importedAgentId);
          }
        }
        // #1573: the grant WRITES happen inside the anchored transaction below,
        // which re-plans on txCtx. This pre-check only surfaces typed refusals
        // (and conceals an unlicensed foreign parent) before any write.
        void autoGrantIds;
      } else {
        // spec 047 personal path: no org ⇒ no AgentOrgGrant. The install is
        // licensed by the OWNER's AgentSubscription instead. A user may install
        // a PUBLIC Agent, their own Agent, or an ORGANIZATION-visible Agent
        // whose organization they currently belong to (#1148). Both install
        // doors use the same canonical read gate and eligibility predicate.
        const installAgent = await ctx.db.agent.findUniqueOrThrow({
          where: { id: resolvedAgentId },
          select: { visibility: true, ownerUserId: true, organizationId: true, deletedAt: true },
        });
        personalAgentOrgId = installAgent.organizationId;
        const isOwnAgent = installAgent.ownerUserId !== null && installAgent.ownerUserId === ctx.userId;
        await requirePersonalAppAgentInstall(ctx,installAgent,agentRef,ctx.userId ?? null);
        // spec 047: cascade-install provisions each dependency as its own
        // ORG-scoped App — unsupported for a personal App in v1. Reject BEFORE
        // any write (subscription / App create) so a rejected call never leaves
        // an orphan App + AppAgent behind (codex review, #685). Required deps
        // always cascade; optional deps cascade when listed in installOptional —
        // either means "has deps to install", which a personal App can't do yet.
        const requiredDeps = await ctx.db.agentImport.count({
          where: { parentAgentId: resolvedAgentId, required: true },
        });
        if (requiredDeps > 0) {
          throw new GraphQLError('Installing an agent with required dependencies as a personal App is not supported yet.', {
            extensions: { code: 'BAD_USER_INPUT', agentId: resolvedAgentId },
          });
        }
        if (installOptional && installOptional.length > 0) {
          throw new GraphQLError('Installing optional dependencies as a personal App is not supported yet.', {
            extensions: { code: 'BAD_USER_INPUT', agentId: resolvedAgentId },
          });
        }
        // License the install with the owner's subscription (idempotent,
        // activates immediately in v1). Skipped for the owner's own agent —
        // ownership already licenses it.
        personalSubscription = !isOwnAgent;
        // #848: refuse a revoked licence BEFORE the supplied-URN reclaim below hard-deletes a tombstone in its own committed
        // transaction. The same check runs again, locked, inside the install transaction (the race-proof one).
        if (personalSubscription) await requireSubscriptionNotRevoked(ctx.db, ctx.userId!, resolvedAgentId);
      }

      // Hard-delete a soft-deleted collision so the URN can be reused (a supplied `urn` only, #5203 S3)
      // (same pattern as createAgent/createMemory).
      //
      // Spec 021 FR-027: App.urn is no longer globally unique — the
      // partial unique index `apps_urn_active_uniq` only enforces
      // uniqueness on rows where `uninstalled_at IS NULL`. Resolve the
      // active row via `findFirst` with the active-row filter so
      // uninstalled history rows sharing the same URN don't surface
      // here.
      const existing = urn != null ? await ctx.db.app.findFirst({
        where: { urn: appUrn, uninstalledAt: null },
      }) : null;
      if (existing) {
        if (existing.deletedAt) {
          // #974 / cor:agt:020:02: a soft-deleted App keeps reserving all of
          // its workers' names — history (PR trailers, chat archives)
          // references them, and `Worker.appId` is onDelete: Cascade, so
          // hard-deleting the tombstone here would silently take the castings
          // with it and recycle their permanently-reserved names. Refuse
          // instead.
          await assertNoWorkers(ctx.db, existing.id, appUrn, 'reclaim');
          // #1468 — the delete cascades the App's memories: refused while one
          // is a stamped corpus still holding a spec.
          const reclaimTeardowns = await ctx.db.$transaction(async (tx) => {
            await assertNoInstallMemories(tx, existing.id, appUrn);
            await detachAppOwnerMemories(tx, [existing.id]);
            const doomed = await tx.memory.findMany({ where: { appId: existing.id }, select: { id: true } });
            await assertMemoriesMayBeRemoved(tx, doomed.map((m) => m.id), MEMORY_REMOVAL_OPS.reclaimAppUrn);
            // #4828: an App soft-deleted BEFORE its deletion tore its tool registrations down still holds live connection rows, which this
            // hard delete would cascade away silently; collect them first, ask their tools after the commit. Rows already torn down return nothing.
            const torn = await softDeleteChatToolConnections(tx, { appId: existing.id }, ctx.userId ?? ctx.clientId ?? null);
            await tx.app.delete({ where: { id: existing.id } });
            return torn;
          });
          dispatchChatToolTeardown(reclaimTeardowns);
        } else {
          // #2785: typed, like the memory collision (#2819); a plain Error is
          // masked as INTERNAL_SERVER_ERROR (cor:api:260:01). Names only the
          // URN the caller sent, never a holder field.
          throw suppliedUrnConflict();
        }
      }
      // 023-app-shape Phase 2b: App↔Agent moved from `App.agentId` to the
      // N:M `AppAgent` join. Create the App, then immediately link the
      // requested Agent via an AppAgent row.
      // #1573: the license writes (org grants for the Agent and each selected
      // dependency, or the personal owner's subscription) and the App + its
      // AppAgent install commit TOGETHER under the anchors their revokers take
      // exclusively: the owning org (or the owning user, added by the helper as
      // the actor) and every Agent being licensed. After the anchor wait the
      // gate re-runs on txCtx: org ADMIN and the #1584 license plan, or the
      // personal owner eligibility rule, including current org membership.
      const licensedAgentIds = [resolvedAgentId, ...selectedImports.map((imp) => imp.importedAgentId)];
      // #5016: a cascading install adds the App itself plus each dependency that has no App in the organization yet (the loop below reuses
      // one that has). A personal App never cascades. The main transaction asks for all of them at once; each dependency's own
      // transaction asks for its one App again, so a call racing in between cannot overshoot.
      const newDependencyApps = resolvedOrgId
        ? await Promise.all([...new Set(selectedImports.map((imp) => imp.importedAgentId))].map(async (agentId) =>
          (await findExistingDependencyApp(ctx.db, resolvedOrgId, agentId)) ? 0n : 1n,
        )).then((xs) => xs.reduce<bigint>((a, b) => a + b, 0n))
        : 0n;
      const createdApp = await retryDerivedSlugRace(derived, (e) => isUrnUniqueViolationOf(e, ['App']), async () => {
      clearInstallGrantReport(ctx.installGrantReportCollector);
      if (derived) appUrn = await mintAppUrn();
      return withAuthorizedTx(
        ctx,
        [
          ...(resolvedOrgId ? [{ kind: 'org' as const, id: resolvedOrgId }] : []),
          ...(personalAgentOrgId ? [{kind: 'org' as const,id:personalAgentOrgId}] : []),
          ...[...new Set(licensedAgentIds)].map((id) => ({ kind: 'agent' as const, id })),
        ],
        async (txCtx) => {
          if (resolvedOrgId) {
            await requireOrgRole(txCtx, resolvedOrgId, 'ADMIN');
            txAutoGrantIds = [];
            if (await planOrgAgentInstallGrant(txCtx.db, resolvedOrgId, resolvedAgentId, agentRef)) {
              txAutoGrantIds.push(resolvedAgentId);
            }
            for (const imp of selectedImports) {
              if (await planOrgAgentInstallGrant(txCtx.db, resolvedOrgId, imp.importedAgentId, agentRef, true)) {
                txAutoGrantIds.push(imp.importedAgentId);
              }
            }
          } else {
            const current = await txCtx.db.agent.findUnique({
              where: { id: resolvedAgentId },
              select: { visibility: true, ownerUserId: true, organizationId:true, deletedAt: true },
            });
            await requirePersonalAppAgentInstall(txCtx,current,agentRef,ctx.userId ?? null);
          }
        },
        async (tx, txCtx) => {
          if (personalSubscription) await requireSubscriptionNotRevoked(tx, ctx.userId!, resolvedAgentId); // #848: before any write
          for (const id of new Set(txAutoGrantIds)) {
            await ensureAgentOrgGrant(tx, resolvedOrgId!, id);
          }
          if (personalSubscription) await ensureAgentSubscription(tx, ctx.userId!, resolvedAgentId);
        await requireOwnerHeadroom(tx, { owner: resolvedOrgId ? { organizationId: resolvedOrgId } : { userId: ownerUserId! }, key: 'apps', amount: 1n + newDependencyApps, caller: ctx.userId ? { userId: ctx.userId } : null });
        const app = await tx.app.create({
          data: {
            organizationId: resolvedOrgId,
            ownerUserId,
            name,
            urn: appUrn,
            surfaces: surfaces ?? undefined, // undefined → use the schema default ['chat']
            trainingMode: trainingMode ?? false,
            ...(policy !== undefined && policy !== null ? { policy: policy as never } : {}),
            appType: appType ?? 'WORKSTATION',
            description: description ?? null,
            agentTools: agentTools ?? [],
            expiresAt: expiresAt ? new Date(expiresAt) : undefined,
            createUserPermission: createUserPermission ?? 'EXPLICIT',
            identifyUserMethod: identifyUserMethod ?? 'USER_ID',
            sessionTimeoutSeconds: sessionTimeoutSeconds ?? 900,
            anonymousTtlDays: anonymousTtlDays ?? 7,
            createdBy: ctx.userId ?? null,
            appAgents: { create: { agentId: resolvedAgentId, createdBy: ctx.userId ?? null } },
          },
          include: APP_INCLUDE,
        });
          // #2553: the App's reserved project AT0, in the transaction that creates the App.
          await ensureProjectZero(tx, app.id, { userId: app.ownerUserId ?? ctx.userId ?? null });
          // #4175 (cor:acl:140:01): the new App's install turns the Agent's grant requests, and those of every import it derives
          // (a new App has no earlier install, so all of them are new), into pending grants, in this transaction. App! carries no report:
          // a stated limit of #4175, follow-up #5525.
          const requests = await writeInstallGrantRequests(tx, {
            appId: app.id, triggeredByUserId: ctx.userId ?? null,
            agentIds: [resolvedAgentId, ...(await tx.agentImport.findMany({ where: { parentAgentId: resolvedAgentId }, select: { importedAgentId: true }, orderBy: { position: 'asc' } })).map((i) => i.importedAgentId)],
          });
          await collectInstallGrantReport(txCtx, requests);
          // 009-install-agent-flow T015: the installer is auto-added as an
          // AppMember with role 'owner' when the Agent's installationPolicy
          // permits it, routed through ensureAppMember so the memberRoles +
          // maxMembers invariants from 008 R-7 hold. #1573 (Chip, Atilla):
          // granted INSIDE the transaction that creates the App, so no
          // deleteApp / removeAppMember can act on the App between its
          // creation and this membership grant. ctx.userId may be absent for a
          // platform-admin caller; there is then no user to grant it to.
          // #2171 (R211): the App offers the union of its Agents' roles
          // (a union of one here); ensureAppMember re-decides under the fences.
          const offered = await loadOfferedMemberRoles(tx, app.id);
          // #7044, #6154 (b): a creator whose only claim is the platform role gets no owner row, whether they are outside the
          // owning organization or an ordinary member of it; the App is still created and they manage it as a platform admin.
          if (offered.roles.includes('owner') && ctx.userId && !(await managesOnlyByPlatformRole(txCtx, app))) {
            await ensureAppMember(tx, app.id, ctx.userId, 'owner', { actorId: ctx.userId });
          }
          return app;
        },
      );
      }, suppliedUrnConflict);

      // #951 — provision the App's own class='app' shared memory NOW, the way
      // an Agent's system memory is provisioned at Agent-create time. Until
      // this, the memory was created lazily on the first shared/team chat
      // post, so a freshly installed App's only memory was the Agent's
      // system memory — which is READ-ONLY from every App that runs it
      // (cor:dmo:050:03). That left a correctly-built App badged "read-only"
      // in the portal with no writable memory at all, and made `hadron team
      // init -m <memory>` unrunnable: the memory it needs did not exist until
      // somebody posted to the chat first.
      //
      // Best-effort: the App itself is already committed (createApp is not one
      // transaction), and the lazy provisioners are still in place, so a
      // failure here must not fail the install — it only defers provisioning
      // to first post, which is exactly the old behavior.
      await provisionAppSharedMemory(ctx, createdApp, resolvedAgentId);
      // Spec 049 Phase 4 (D-2026-09-13-006): the default Channel is created WITH
      // the App — nothing is unprotected before the first post. The core makes
      // root, row and default link in ONE transaction, so a failure here leaves
      // NO root behind (never a live `chats:team` without its Channel — Copilot
      // on PR #1165); the App row is committed, and the first post's bootstrap
      // provisions both. Logged at error level so the gap is visible.
      try {
        await ensureDefaultChannelForApp(ctx.db, createdApp, ctx.userId ?? null);
      } catch (err) {
        console.error(`[createApp] default Channel provisioning failed for App ${createdApp.id} — deferred to first post:`, err);
      }

      // 036-ai-service-config: the legacy aiProvider/aiModel/aiApiKey args
      // become the App's 'default' registry config (deploy-time override
      // that wins over the Agent's default in the resolution walk).
      if (aiProvider && aiModel) {
        // Validated before the App was created (top of this resolver).
        await ctx.db.aiServiceConfig.create({
          data: {
            appId: createdApp.id,
            name: DEFAULT_AI_CONFIG_NAME,
            provider: aiProvider,
            model: aiModel,
            ...(aiApiKey
              ? { apiKeyEncrypted: encryptToken(aiApiKey), apiKeyPreview: apiKeyPreviewOf(aiApiKey) }
              : {}),
            createdBy: ctx.userId ?? null,
          },
        });
      }

      // 008-agent-installation T059: cascade-install required deps.
      // Walk AgentImport rows for the parent and install each one as its own
      // App (or reuse an existing App in the same org for the same dep).
      // Required imports always cascade; optional imports cascade only when
      // their id appears in `installOptional`.
      // 009-install-agent-flow: the outer `if (resolvedAgentId)` guard is
      // dropped — agentId is always present post-009.
      // spec 047: cascade-install provisions each dependency as its own
      // ORG-scoped App (it threads resolvedOrgId + org.urn). A personal App has
      // no org, so cascade is unsupported there — the personal branch above
      // already rejected any agent-with-deps BEFORE writes, so here we simply
      // scope the cascade to org-owned Apps.
      if (resolvedOrgId) {
        const org = await ctx.db.organization.findUniqueOrThrow({ where: { id: resolvedOrgId }, select: { urn: true } });
        for (const imp of selectedImports) {

          // Reuse an existing App for the same (org, dep agent) — one App per
          // (org, Agent) pair (v1 doesn't support per-bundle namespacing of
          // dep installations, per spec User Story 3 acceptance scenario 4).
          const existingDepApp = await findExistingDependencyApp(ctx.db, resolvedOrgId, imp.importedAgentId);
          if (existingDepApp) continue;

          // Derive a sensible URN for the dep's App. Use the imported
          // Agent's slug; fall back to `dep-${id}` if the URN doesn't have
          // a slug suffix (defensive — all 008-shape Agents have URNs).
          const depAgent = await ctx.db.agent.findUniqueOrThrow({
            where: { id: imp.importedAgentId },
            select: { name: true, urn: true },
          });
          const depSlug =
            depAgent.urn.split(':').slice(1).join(':') || `dep-${imp.importedAgentId}`;
          let depUrn = `${org.urn}:${depSlug}`;
          // If the URN happens to collide with a soft-deleted App, hard-delete
          // it (same pattern as the parent App branch above). For non-deleted
          // collisions, append the imported-agent id as a disambiguator.
          // Spec 021 FR-027: active-row resolution (uninstalled history rows
          // sharing this URN don't count as a collision).
          const depCollision = await ctx.db.app.findFirst({
            where: { urn: depUrn, uninstalledAt: null },
          });
          if (depCollision) {
            if (depCollision.deletedAt) {
              // Same reclaim rule as the parent App branch: `Worker.appId`
              // cascades, so hard-deleting a retired App here would delete its
              // castings and recycle their permanently-reserved names.
              await assertNoWorkers(ctx.db, depCollision.id, depUrn, 'reclaim');
              // #1468 — same cascade rule as the parent App branch.
              const depTeardowns = await ctx.db.$transaction(async (tx) => {
                await assertNoInstallMemories(tx, depCollision.id, depUrn);
                await detachAppOwnerMemories(tx, [depCollision.id]);
                const doomed = await tx.memory.findMany({ where: { appId: depCollision.id }, select: { id: true } });
                await assertMemoriesMayBeRemoved(tx, doomed.map((m) => m.id), MEMORY_REMOVAL_OPS.reclaimAppUrn);
                const torn = await softDeleteChatToolConnections(tx, { appId: depCollision.id }, ctx.userId ?? ctx.clientId ?? null); // #4828, as above
                await tx.app.delete({ where: { id: depCollision.id } });
                return torn;
              });
              dispatchChatToolTeardown(depTeardowns);
            } else {
              depUrn = `${depUrn}:${imp.importedAgentId.slice(-8)}`;
            }
          }

          // #1573: each dependency App's install commits under the org and the
          // imported Agent's anchors (revokeAgentOrgGrant / org-role revokers
          // hold them exclusively), with org ADMIN and the dependency's license
          // re-checked on txCtx; a same-org grant that is missing is written in
          // the same transaction.
          let depAutoGrant = false;
          const depApp = await withAuthorizedTx(
            ctx,
            [{ kind: 'org', id: resolvedOrgId }, { kind: 'agent', id: imp.importedAgentId }],
            async (txCtx) => {
              await requireOrgRole(txCtx, resolvedOrgId, 'ADMIN');
              depAutoGrant = await planOrgAgentInstallGrant(txCtx.db, resolvedOrgId, imp.importedAgentId, agentRef, true);
            },
            async (tx, txCtx) => {
              if (depAutoGrant) await ensureAgentOrgGrant(tx, resolvedOrgId, imp.importedAgentId);
              await requireOwnerHeadroom(tx, { owner: { organizationId: resolvedOrgId }, key: 'apps', caller: ctx.userId ? { userId: ctx.userId } : null });
              const cascaded = await tx.app.create({
                data: {
                  organizationId: resolvedOrgId,
                  name: `${depAgent.name} (cascaded from ${name})`,
                  urn: depUrn,
                  surfaces: ['chat'], // dep installs default to chat surface
                  trainingMode: false,
                  createdBy: ctx.userId ?? null,
                  appAgents: {
                    create: { agentId: imp.importedAgentId, createdBy: ctx.userId ?? null },
                  },
                },
              });
              // #2553: the cascaded App's reserved project AT0, in the same transaction.
              await ensureProjectZero(tx, cascaded.id, { userId: ctx.userId ?? null });
              // #4175: the cascaded dependency App is an install like any other (no report on App!: #5525).
              const requests = await writeInstallGrantRequests(tx, { appId: cascaded.id, agentIds: [imp.importedAgentId], triggeredByUserId: ctx.userId ?? null });
              await collectInstallGrantReport(txCtx, requests);
              return cascaded;
            },
          );
          // #951: a cascaded dependency App is an App like any other — it gets
          // its shared memory at install time too, not on first chat.
          await provisionAppSharedMemory(ctx, depApp, imp.importedAgentId);
        }
      }

      return createdApp;
    },

    updateApp: async (
      _: unknown,
      {
        ref,
        name,
        urn,
        appType,
        role, // accepted and ignored (#4464)
        description,
        agentTools,
        aiProvider,
        aiModel,
        aiApiKey,
        expiresAt,
        surfaces,
        trainingMode,
        chatTurnLimits,
        // App-original fields
        createUserPermission,
        identifyUserMethod,
        sessionTimeoutSeconds,
        sessionDormancyDays,
        agentSessionsExpire,
        anonymousTtlDays,
        teamDarkWindowSeconds,
        policy,
      }: {
        ref: string; name?: string; urn?: string;
        appType?: AppType;
        role?: AppMembershipRole;
        description?: string;
        agentTools?: string[];
        // GraphQL nullable args: explicit null is meaningful here
        // (aiProvider: null clears the App's 'default' AI config).
        aiProvider?: string | null;
        aiModel?: string | null;
        aiApiKey?: string | null;
        expiresAt?: string;
        surfaces?: string[];
        trainingMode?: boolean;
        createUserPermission?: 'DENY' | 'EXPLICIT' | 'IMPLICIT';
        identifyUserMethod?: 'USER_ID' | 'SECRET';
        sessionTimeoutSeconds?: number;
        sessionDormancyDays?: number | null;
        agentSessionsExpire?: boolean | null;
        anonymousTtlDays?: number;
        chatTurnLimits?: unknown;
        // #4531 (cor:agt:050:34, QCB = B): the App's own dark-team window, 600..86400; null is refused, omitted preserves.
        teamDarkWindowSeconds?: number | null;
        // #510: app-layer action-policy link (cor:acl:040:02).
        // Explicit null clears; omitted preserves.
        policy?: unknown;
      },
      ctx: Context,
    ) => {
      // 007-entity-id-or-urn: ref may be ID, bare URN, or prefixed URN.
      // #5817 (hrn:node:hadronmemory.com:specs:cor:agt:070:07): an App key is never admitted here (`mayManage` needs a
      // user), so a key's whole call is this gate's refusal: recorded once as an `app_write` use with the refusal's code,
      // from the outer client, apart from the call. `countOf` null: an admitted call would record nothing, which the
      // #5817 pins rule out by asserting every key call is refused.
      const key = appKeyCaller(ctx);
      const app = key
        ? await recordedKeyCall(ctx.db as PrismaClient, key, 'app_write', () => requireUpdateAppTarget(ctx, ref), null)
        : await requireUpdateAppTarget(ctx, ref);
      const resolvedId = app.id;
      // #3982: only an admitted caller learns the retained row's deleted state.
      if (app.deletedAt) {
        throw new GraphQLError('This App is deleted.', { extensions: { code: 'APP_DELETED', appId: app.id } });
      }
      // #3976 (cor:dmo:050:21): an uninstalled App is kept read-only, its own
      // fields included. Refused AFTER the gate, so only a caller the gate admits
      // learns the install state; re-judged under the row lock below.
      assertAppNotUninstalled(app);
      // #1734: the gate above also admits a platform admin to a USER-owned App. The AI arguments set where its provider key
      // goes, so they keep the tenant gate (the owner alone there); that admin clears through clearAppAIConfig.
      if (aiProvider !== undefined || aiModel !== undefined || aiApiKey !== undefined) await requireOwnerOrOrgRole(ctx, app, 'ADMIN');
      const validatedChatLimits = validateChatLimitSettings(chatTurnLimits);
      // #510: the app-layer action-policy link (cor:acl:040:02) — validate
      // shape before storing; explicit null clears (= no restriction).
      assertAppPolicyShape(policy);
      // Ruling DY-5: a dormancy threshold is a positive whole number of days.
      // Loud rather than clamped: a 0 would make every lapsed session dormant.
      if (sessionDormancyDays != null && (!Number.isInteger(sessionDormancyDays) || sessionDormancyDays < 1)) {
        throw new GraphQLError('sessionDormancyDays must be a positive whole number of days.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      // #2403: after the access gate, before any write.
      assertPositiveSessionTimeout(sessionTimeoutSeconds);
      // #4531: after the access gate, before any write; the same gate as every other updateApp field.
      assertTeamDarkWindow(teamDarkWindowSeconds);
      // URN updates: accept a new slug and rebuild the full URN against the
      // app's current org.
      // #5789: the full URN is composed inside the transaction, from the organization root read under that row's lock.
      let newUrn: string | undefined;
      let renamedSlug: string | undefined;
      if (urn !== undefined) {
        if (!app.organizationId) {
          throw new GraphQLError('Renaming via urn is not supported for user-owned Apps.', { extensions: { code: 'BAD_USER_INPUT' } });
        }
        renamedSlug = deriveSlugFromName(urn); // #574: shared slugify
      }
      // 036-ai-service-config: the legacy aiProvider/aiModel/aiApiKey args
      // maintain the App's 'default' registry config. Explicit null
      // aiProvider clears the whole config (legacy column-null semantics);
      // aiApiKey '' clears just the key.
      const applyAiConfig = async (db: Prisma.TransactionClient): Promise<void> => {
      if (aiProvider !== undefined || aiModel !== undefined || aiApiKey !== undefined) {
        const existing = await db.aiServiceConfig.findFirst({
          where: { appId: resolvedId, name: DEFAULT_AI_CONFIG_NAME },
        });
        if (aiProvider === null) {
          if (existing) await db.aiServiceConfig.delete({ where: { id: existing.id } });
        } else {
          const provider = aiProvider ?? existing?.provider;
          const model = aiModel ?? existing?.model;
          if (!provider || !model) {
            // Clearing/keeping a key on an App with no saved config stays a
            // no-op (legacy column semantics tolerated key-only clears), but
            // any attempt to SET a partial config errors cleanly instead of
            // silently dropping the args (PR #262 review).
            if (aiProvider || aiModel || aiApiKey) {
              throw new GraphQLError(
                'aiProvider and aiModel are both required when configuring AI for an App that has no saved config',
                { extensions: { code: 'AiConfigValidationError' } },
              );
            }
          } else {
            try {
              validateProviderAndParams(provider, null);
            } catch (e) {
              rethrowAiConfigTyped(e);
            }
            // This legacy surface cannot set an endpoint, so an
            // openai-compatible config through it must keep the one it has
            // (same provider) — a provider change clears it below (#1373).
            try {
              const keptEndpoint = existing && existing.provider === provider ? existing.endpoint : null;
              requireEndpointFor(provider, keptEndpoint);
              requireKeyFor({ provider, endpoint: keptEndpoint }, aiApiKey === undefined ? !!existing?.apiKeyEncrypted : !!aiApiKey, 'APP');
            } catch (e) {
              rethrowAiConfigTyped(e);
            }
            const keyFields = apiKeyWriteFields(aiApiKey);
            if (existing) {
              // Re-judged on the LOCKED row (#1380 / #1389 review): a concurrent edit
              // after the read above must not let this write keep a provider
              // whose endpoint or key was cleared in between.
              {
                const tx = db;
                const cur = await lockAiServiceConfig(tx, existing.id);
                if (!cur) throw new AiServiceConfigNotFoundError(existing.id);
                // Omitted args keep what the row holds NOW, not what the read
                // above saw (#1380 review), and the resulting config is judged
                // again: provider, endpoint, key (#1389 review).
                const lockedProvider = aiProvider ?? cur.provider;
                const lockedModel = aiModel ?? cur.model;
                try {
                  validateProviderAndParams(lockedProvider, null);
                  const keptEndpoint = cur.provider === lockedProvider ? cur.endpoint : null;
                  requireEndpointFor(lockedProvider, keptEndpoint);
                  requireKeyFor({ provider: lockedProvider, endpoint: keptEndpoint }, aiApiKey === undefined ? !!cur.apiKeyEncrypted : !!aiApiKey, 'APP');
                } catch (e) {
                  rethrowAiConfigTyped(e);
                }
                await tx.aiServiceConfig.update({
                  where: { id: cur.id },
                  data: {
                    provider: lockedProvider,
                    model: lockedModel,
                    ...keyFields,
                    // #1380 review: a legacy surface can express neither a style nor
                    // an endpoint, and both were chosen for the OLD provider. Any
                    // provider change clears both, so the new provider starts
                    // from its own defaults and the new key never goes to the
                    // old host.
                    ...(lockedProvider !== cur.provider ? { endpoint: null, apiStyle: null } : {}),
                    updatedBy: ctx.userId ?? null,
                  },
                });
              }
            } else {
              await db.aiServiceConfig.create({
                data: {
                  appId: resolvedId,
                  name: DEFAULT_AI_CONFIG_NAME,
                  provider,
                  model,
                  ...keyFields,
                  createdBy: ctx.userId ?? null,
                },
              });
            }
          }
        }
      }
      };

      // #1079 — a rename and its alias record commit TOGETHER. Separately, the
      // window between them is exactly the failure the alias map exists to
      // prevent: the old URN has stopped resolving and nothing remembers it.
      //
      // This is the App arm of that fix, and it is the one #1079 was filed for:
      // a worker URN embeds the App slug, so renaming an App silently 404'd
      // every worker URN published in a commit trailer or issue signature. The
      // alias heals them without workerRef changing, because a worker URN is
      // resolved by resolving its App URN first.
      return ctx.db.$transaction(async (tx) => {
        // #5789 (hrn:node:hadronmemory.com:specs:cor:urn:030:01): a URN rename holds the organization row FOR SHARE before
        // the App lock (lock order organization -> memories -> agents -> apps) and composes its target from the root read
        // under that lock. An organization rename holds the row FOR UPDATE through its cascade, so the two serialize
        // there: composed from a root read before the wait, this request wrote a URN under an organization name that no
        // longer existed.
        if (renamedSlug !== undefined) {
          const [root] = await tx.$queryRaw<{ urn: string }[]>`
            SELECT urn FROM organizations WHERE id = ${app.organizationId} FOR SHARE
          `;
          if (!root) throw new Error(`App ${resolvedId}: its organization row is missing`);
          newUrn = `${root.urn}:${renamedSlug}`;
        }
        // Lock and RE-READ the urn inside the transaction (PR #1080 review,
        // Codex + Copilot P2). The row above was read before the transaction
        // opened, so two concurrent renames could both record the SAME old urn
        // and the intermediate identity — committed, and returned to whoever
        // made the first call — would never be aliased at all. Reading under
        // FOR UPDATE serializes the renames and makes each one record the urn it
        // actually superseded. `updateOrganization` already did this; the three
        // single-entity paths did not.
        const [lockedRow] = await tx.$queryRaw<{ urn: string; uninstalled_at: Date | null; deleted_at: Date | null }[]>`
          SELECT urn, uninstalled_at, deleted_at FROM apps WHERE id = ${resolvedId} FOR UPDATE
        `;
        // #4006 (cor:dmo:050:21): a deleted App is no longer a target for writes. A delete that
        // committed after admission must refuse before applyAiConfig and recordUrnRename, rolling
        // the transaction back. The caller is admitted, so an id ref gets APP_DELETED (#3982); a URN
        // ref gets the answer admission gives a URN naming a deleted App (it reaches no row).
        if (lockedRow?.deleted_at) {
          if (isEntityId(ref)) {
            throw new GraphQLError('This App is deleted.', { extensions: { code: 'APP_DELETED', appId: resolvedId } });
          }
          throw new AppNotFoundError(ref);
        }
        // #3976: re-judged on the LOCKED row — an uninstall that committed after the
        // read above must not let any write through. Throwing rolls the transaction
        // back, including the AI-config change applied below.
        assertAppNotUninstalled({ id: resolvedId, uninstalledAt: lockedRow?.uninstalled_at ?? null });
        await applyAiConfig(tx);
        if (newUrn !== undefined) {
          await recordUrnRename(tx, {
            entityType: 'APP',
            entityId: resolvedId,
            // The `urn` column already holds the normalized lookup form the
            // resolvers query, so it is recorded verbatim — re-normalizing here
            // would introduce a second normalizer that can disagree with it.
            oldUrn: lockedRow?.urn ?? app.urn,
            newUrn,
            createdBy: ctx.userId ?? ctx.clientId ?? null,
          });
        }
        return tx.app.update({
        where: { id: resolvedId },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(newUrn !== undefined ? { urn: newUrn } : {}),
          ...(appType !== undefined ? { appType } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(agentTools !== undefined ? { agentTools } : {}),
          ...(expiresAt !== undefined ? { expiresAt: expiresAt ? new Date(expiresAt) : null } : {}),
          ...(surfaces !== undefined ? { surfaces } : {}),
          ...(trainingMode !== undefined ? { trainingMode } : {}),
          ...(createUserPermission !== undefined ? { createUserPermission } : {}),
          ...(identifyUserMethod !== undefined ? { identifyUserMethod } : {}),
          ...(sessionTimeoutSeconds !== undefined ? { sessionTimeoutSeconds } : {}),
          ...(sessionDormancyDays != null ? { sessionDormancyDays } : {}),
          ...(agentSessionsExpire != null ? { agentSessionsExpire } : {}),
          ...(anonymousTtlDays !== undefined ? { anonymousTtlDays } : {}),
          ...(teamDarkWindowSeconds != null ? { teamDarkWindowSeconds } : {}),
          ...(policy !== undefined ? { policy: policy as never } : {}),
          ...(validatedChatLimits !== undefined ? { chatTurnLimits: validatedChatLimits === null ? Prisma.DbNull : validatedChatLimits } : {}),
          updatedBy: ctx.userId ?? null,
        },
        include: APP_INCLUDE,
        });
      });
    },

    /**
     * #1734 (hrn:node:hadronmemory.com:specs:cor:dmo:050:12): the App twin of clearAgentAIConfig, and the one thing a
     * platform admin may do to a USER-owned App's AI configuration. The read gate's answer, never the App: the caller may
     * not read what they cleared. A person's App loses every named config; an organization's App its default one.
     */
    clearAppAIConfig: async (_: unknown, { appRef }: { appRef: string }, ctx: Context) => {
      const app = await requireUpdateAppTarget(ctx, appRef);
      if (app.deletedAt) throw new GraphQLError('This App is deleted.', { extensions: { code: 'APP_DELETED', appId: app.id } });
      await withAuthorizedTx(
        ctx,
        appDeleteAnchors(app),
        async (txCtx) => {
          const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: app.id } });
          if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) throw authorizationDenied();
          await requireAppManageAccess(txCtx, current, 'ADMIN');
        },
        async (tx) => {
          await lockAiConfigAppOwnerInstalled(tx, app.id);
          await tx.aiServiceConfig.deleteMany({
            where: { appId: app.id, ...(app.ownerUserId !== null ? {} : { name: DEFAULT_AI_CONFIG_NAME }) },
          });
        },
        // The row is written FOR UPDATE above, so the shared anchor would only be upgraded.
        { lockMode: 'exclusive' },
      );
      return true;
    },

    deleteApp: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      // 007-entity-id-or-urn: ref may be ID, bare URN, or prefixed URN.
      // #3975 (cor:dmo:050:21, cor:api:140:02): a missing App and a refused caller get the one `authorizationDenied()`, by id and URN;
      // the state refusals (deleted, ambiguous URN) come only after the gate. See locateForDelete.
      const target = await locateForDelete(ctx, ref);
      if (target.kind === 'none') throw authorizationDenied();
      if (target.kind === 'ambiguous') {
        // The ambiguity is shown only to a caller the gate admits on every claimant; anyone else gets the uniform refusal.
        if (target.candidates.length === 0) throw authorizationDenied();
        for (const c of target.candidates) await requireAppLifecycleAccess(ctx, c);
        throw new AmbiguousLegacyUrnError(target.ref);
      }
      const app = target.app;
      const resolvedId = app.id;
      await requireAppDeleteAccess(ctx, app);
      // Soft-delete the App. The deletedAt-null guard keeps the original deletedAt under a concurrent double-delete.
      // #3997 (cor:sec:010:01 "a secret never outlives its owner"): its App-owned secrets go in the SAME transaction, each
      // with a DELETE event, and the owner's tombstone (the durable start of the one-year event retention, R25) is written
      // when the App has events. The BEFORE DELETE trigger on `apps` covers the hard-delete paths (account erasure, URN reclaim).
      const teardowns = await withAuthorizedTx(
        ctx,
        appDeleteAnchors(app),
        async (txCtx) => {
          const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedId } });
          if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
            throw new Error('App ownership changed; retry deletion');
          }
          await requireAppLifecycleAccess(txCtx, current);
        },
        async (tx) => {
          const deleted = await tx.app.updateMany({
            where: { id: resolvedId, deletedAt: null },
            data: { deletedAt: new Date(), deletedBy: ctx.userId ?? null },
          });
          // #3690: an App that HOLDS a grant (another App's grantee) is a holder that went: those grants end here, after the apps FOR
          // UPDATE lock. Its OWN grants allow nothing already (the live check reads `apps.deleted_at`) and cascade at the reclaim.
          if (deleted.count > 0) await endHeldGrants(tx, 'app', resolvedId, 'APP_DELETED');
          if (deleted.count > 0) {
            const actor = secretActorOf(ctx);
            const secrets = await tx.secret.findMany({ where: { ownerType: 'app', ownerId: resolvedId }, select: { id: true, name: true } });
            for (const secret of secrets) await recordSecretEvent(tx, { ownerId: resolvedId, secretId: secret.id, secretName: secret.name, kind: 'DELETE', actor });
            await tx.$executeRaw`UPDATE secret_read_clients SET end_reason = 'SECRET_DELETED', ended_at = (clock_timestamp() AT TIME ZONE 'UTC')
               WHERE app_id = ${resolvedId} AND ended_at IS NULL`;
            await tx.secret.deleteMany({ where: { ownerType: 'app', ownerId: resolvedId } });
            await tx.$executeRaw`INSERT INTO secret_owner_tombstones (owner_type, owner_id)
              SELECT 'app', ${resolvedId} WHERE EXISTS (SELECT 1 FROM secret_events WHERE owner_type = 'app' AND owner_id = ${resolvedId})
              ON CONFLICT DO NOTHING`;
            // #4828 (cor:dmo:080:04): the App's Telegram bot and the Slack workspaces it is the default App of go in the same transaction;
            // the tools are asked to drop their side after the commit. An App already deleted returns nothing here, so a repeat asks nothing.
            return softDeleteChatToolConnections(tx, { appId: resolvedId }, ctx.userId ?? ctx.clientId ?? null);
          }
          return [] as ChatToolTeardown[];
        },
        // #3974: Uninstalled → Deleted while uninstalled (cor:dmo:050:21), by id only. resolveAppRef never reaches an uninstalled row by URN, but one uninstalled between the resolve and the lock must not be admitted for a URN either (§10 F1).
        { lockMode: 'exclusive', allowUninstalledApp: isEntityId(ref), afterLock: async (tx) => {
          await tx.$queryRaw`SELECT id FROM apps WHERE id = ${resolvedId} FOR UPDATE`;
        } },
      );
      dispatchChatToolTeardown(teardowns);
      return true;
    },

    // #3774 — App-level uninstall / reinstall (cor:dmo:050:21). deleteApp's gate and lock; see appInstallState.ts.
    uninstallApp: async (_: unknown, { ref }: { ref: string }, ctx: Context) => uninstallApp(ctx, ref),
    reinstallApp: async (_: unknown, { ref }: { ref: string }, ctx: Context) => reinstallApp(ctx, ref),

    installAgentIntoApp: async (
      _: unknown,
      {
        appRef,
        agentRef,
        trainingMode,
      }: { appRef: string; agentRef: string; trainingMode?: boolean },
      ctx: Context,
    ) => {
      const { appAgent, grantRequests } = await installAgentIntoAppCore(ctx, {
        appRef,
        agentRef,
        trainingMode,
      });
      return { appAgent: markNewInstallPayload(appAgent,ctx), grantRequests };
    },

    uninstallAgentFromApp: async (
      _: unknown,
      { appRef, agentRef }: { appRef: string; agentRef: string },
      ctx: Context,
    ) => {
      const result = await uninstallAgentFromAppCore(ctx, { appRef, agentRef });
      return { appId: result.appId, agentId: result.agentId };
    },

    // DEPRECATED — pre-023 callers. Delegates to installAgentIntoAppCore
    // and returns the App for source-compat.
    addAgentToApp: async (
      _: unknown,
      {
        appRef,
        agentRef,
        trainingMode,
      }: { appRef: string; agentRef: string; trainingMode?: boolean },
      ctx: Context,
    ) => {
      const { appId: resolvedAppId } = await installAgentIntoAppCore(ctx, {
        appRef,
        agentRef,
        trainingMode,
      });
      return ctx.db.app.findUniqueOrThrow({
        where: { id: resolvedAppId },
        include: APP_INCLUDE,
      });
    },

    // DEPRECATED — pre-023 callers. Delegates to uninstallAgentFromAppCore
    // and returns the App for source-compat.
    removeAgentFromApp: async (
      _: unknown,
      { appRef, agentRef }: { appRef: string; agentRef: string },
      ctx: Context,
    ) => {
      const { appId: resolvedAppId } = await uninstallAgentFromAppCore(ctx, { appRef, agentRef });
      return ctx.db.app.findUniqueOrThrow({
        where: { id: resolvedAppId },
        include: APP_INCLUDE,
      });
    },

    // 008-agent-installation: AppMember management. Per spec FR-004 / FR-016
    // and contracts/agent-app-graphql.md "ensureAppMember".
    ensureAppMember: async (
      _: unknown,
      { appRef, userRef, role, instruction }: {
        appRef: string;
        userRef: string;
        role: string;
        instruction?: ActInstruction | null;
      },
      ctx: Context,
    ) => {
      // #764: appRef/userRef accept id / URN / (user) handle / email.
      // #4142 (S6 chunk F): the deprecated appId/userId aliases dropped.
      const resolvedAppId = await resolveRequiredAppRef(ctx.db, appRef);
      const app = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });

      // Authorization: ADMIN/OWNER of the App's owning org, the user-owner of a
      // user-owned App, or an existing owner-role AppMember (spec 047 — see
      // callerManagesAppMembers). Holger's ruling on #1718 (team chat #7790,
      // replacing the strict one): an owner-role AppMember has the user-owner's
      // rights, and platform admins manage org Apps. That is safe only because
      // joinApp never self-grants `owner` (#1714).
      const refuse = () => forbiddenError('Forbidden: only org admins or App owners can manage members');
      const initial = await admitMemberAct(ctx, app, instruction, refuse);
      let admission = initial;
      if (!(await callerManagesAppMembers(ctx, app, resolvedAppId))) {
        throw forbiddenError('Forbidden: only org admins or App owners can manage members');
      }

      // Target user resolved AFTER the authorization gate above (which keys off
      // ctx.userId), so an unauthorized caller can't use NOT_FOUND to enumerate
      // users.
      const resolvedUserId = await resolveRequiredUserRef(ctx.db, userRef);
      // #1734, #7044: a platform admin manages an App but does not let themselves in, nor change their own role; whoever
      // manages it in their own right (its owner, an owner-role member, an ADMIN of its organization) is judged as before.
      // Re-asked under the locks below.
      const refuseSelfAdmission = async (c: Context): Promise<void> => {
        if (resolvedUserId === c.userId && (await managesOnlyByPlatformRole(c, app))) throw refuse();
      };
      await refuseSelfAdmission(ctx);
      try {
        await withAuthorizedTx(
          ctx,
          [
            { kind: 'app', id: resolvedAppId }, { kind: 'user', id: resolvedUserId },
            ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
            ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
          ],
          async (txCtx) => {
            const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
            if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
              throw new Error('App ownership changed; retry member management');
            }
            admission = await admitMemberAct(txCtx, app, instruction, refuse, initial, true);
            if (!(await callerManagesAppMembers(txCtx, current, resolvedAppId))) {
              throw forbiddenError('Forbidden: only org admins or App owners can manage members');
            }
            await refuseSelfAdmission(txCtx);
          },
          async (tx) => {
            const { priorRole } = await ensureAppMember(tx, resolvedAppId, resolvedUserId, role, {
              actorId: ctx.userId ?? null,
            });
            // #2766: the act is recorded in its own transaction, after every refusal above.
            if (priorRole === role) await appendStaffingInstructionClaim(tx, { appId: resolvedAppId, admission, operation: 'member.ensure', userId: resolvedUserId });
            await appendMemberSetEvent(tx, { appId: resolvedAppId, actor: staffingActActor(admission), userId: resolvedUserId, priorRole, role, instruction: staffingInstruction(admission) });
          },
          // READ COMMITTED: endCredentialsHolderMayNotHold must see what committed while this waited.
          { isolationLevel: 'ReadCommitted', afterLock: async (tx) => {
            await tx.$queryRaw`SELECT id FROM apps WHERE id = ${resolvedAppId} FOR SHARE`;
            await lockStaffingAct(tx, app, initial, ctx.sessionId);
            await tx.$queryRaw`
              SELECT user_id FROM app_members
              WHERE app_id = ${resolvedAppId} AND user_id = ${ctx.userId} FOR SHARE`;
          } },
        );
      } catch (e: unknown) {
        // Surface typed errors with their canonical messages so the portal
        // can render plain-language banners (Constitution Principle III).
        if (
          e instanceof InvalidRoleError ||
          e instanceof MaxMembersExceededError ||
          e instanceof OrphanAppError ||
          e instanceof OwnerNotOrgMemberError
        ) {
          throw new GraphQLError((e as Error).message, {
            extensions: { code: (e as Error).name },
          });
        }
        throw e;
      }

      return ctx.db.appMember.findUniqueOrThrow({
        where: { appId_userId: { appId: resolvedAppId, userId: resolvedUserId } },
      });
    },

    // 008-agent-installation: removeAppMember. Idempotent — a missing row
    // returns true (no-op). Personal-class Memory at (appId, userId) is
    // retained as an orphan per FR-015.
    removeAppMember: async (_: unknown, args: Parameters<typeof removeAppMemberWithAdmission>[1], ctx: Context) =>
      removeAppMemberWithAdmission(_, args, ctx),

    // 023-app-shape US2: self-service user-level install. The
    // currently-logged-in user joins the App as an AppMember.
    //
    // **No OrgMember check** (FR-009) — this is the affordance that
    // unlocks B2C / therapy / consumer use cases. Maxmembers + role
    // validation are delegated to `joinApp` → `ensureAppMember`.
    joinApp: async (
      _: unknown,
      { appRef }: { appRef: string },
      ctx: Context,
    ) => {
      if (!ctx.userId) {
        throw new GraphQLError('joinApp requires an authenticated user', {
          extensions: { code: 'UNAUTHENTICATED' },
        });
      }
      // resolveAppRef rejects soft-deleted Apps; the controller layer
      // additionally rejects via AppNotFoundError (race after
      // resolveAppRef) and AppUninstalledError. All lifecycle checks
      // live in the controller so direct callers get them too. The
      // try/catch covers both resolveAppRef + joinApp because
      // resolveAppRef can throw the typed errors we want to surface.
      let resolvedAppId: string;
      try {
        ({ id: resolvedAppId } = await resolveAppRef(ctx.db, appRef));
        // #1573: self-service membership is an authority write. Hold the App
        // and its owner (org or user) shared, alongside the joining user the
        // helper adds, so removeAppMember / deleteApp / uninstall (exclusive on
        // the same anchors) cannot pass a join that is about to commit; the
        // owner tuple is re-checked on the locked row. ensureAppMember's
        // capacity lock (inside the same transaction) serializes joins at the cap.
        const owner = await ctx.db.app.findUniqueOrThrow({
          where: { id: resolvedAppId },
          select: { organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
        });
        // Keep the typed lifecycle errors for the ordinary case; only a
        // delete/uninstall racing this join meets the helper's generic denial.
        if (owner.deletedAt) throw new AppNotFoundError(resolvedAppId);
        if (owner.uninstalledAt) throw new AppUninstalledError(resolvedAppId);
        const joiningUserId = ctx.userId;
        await withAuthorizedTx(
          ctx,
          [
            { kind: 'app', id: resolvedAppId },
            ...(owner.organizationId ? [{ kind: 'org' as const, id: owner.organizationId }] : []),
            ...(owner.ownerUserId ? [{ kind: 'user' as const, id: owner.ownerUserId }] : []),
          ],
          async (txCtx) => {
            const current = await txCtx.db.app.findUniqueOrThrow({
              where: { id: resolvedAppId },
              select: { organizationId: true, ownerUserId: true },
            });
            if (current.organizationId !== owner.organizationId || current.ownerUserId !== owner.ownerUserId) {
              throw new Error('App ownership changed; retry the operation');
            }
          },
          // #7044: judged on the transaction's live roles and memberships, under the anchors.
          async (tx, txCtx) => joinApp(tx, {
            appId: resolvedAppId, userId: joiningUserId, closedToJoiner: await managesOnlyByPlatformRole(txCtx, { id: resolvedAppId, ...owner }),
          }),
        );
      } catch (e: unknown) {
        // Surface typed errors with their canonical messages (Constitution
        // Principle III — plain-language banner-friendly).
        if (
          e instanceof InvalidRoleError ||
          e instanceof MaxMembersExceededError ||
          e instanceof OrphanAppError ||
          e instanceof SelfJoinNotAllowedError ||
          e instanceof AppNotFoundError ||
          e instanceof AppUninstalledError
        ) {
          throw new GraphQLError((e as Error).message, {
            extensions: { code: (e as Error).name },
          });
        }
        throw e;
      }
      const appMember = await ctx.db.appMember.findUniqueOrThrow({
        where: { appId_userId: { appId: resolvedAppId, userId: ctx.userId } },
      });
      return { appMember };
    },

    // 023-app-shape US2: self-service user-level uninstall. The
    // currently-logged-in user leaves an App. Idempotent.
    leaveApp: async (
      _: unknown,
      { appRef, instruction }: { appRef: string; instruction?: ActInstruction | null },
      ctx: Context,
    ): Promise<{ appId: string; userId: string }> => {
      if (!ctx.userId) {
        throw new GraphQLError('leaveApp requires an authenticated user', {
          extensions: { code: 'UNAUTHENTICATED' },
        });
      }
      const { id: resolvedAppId } = await resolveAppRef(ctx.db, appRef);
      // Preserve legacy person cleanup: reference resolution already identified the App; no second existence probe.
      // Worker admission is carried into the locked member-removal implementation below.
      const admission = await requireInstructedAct(ctx, resolvedAppId, instruction, async () => true,
        readActInstruction, () => forbiddenError('Forbidden: self-leave requires an instruction or own app.members grant'),
        { name: 'app.members' });
      if (admission.kind === 'person') {
        // Keep legacy person cleanup, including idempotency and the existing App reference resolution.
        await leaveApp(ctx.db, { appId: resolvedAppId, userId: ctx.userId });
      } else {
        // Reuse the locked member gate and canonical removal/no-op records for a worker's self-leave.
        await removeAppMemberWithAdmission(_, { appRef: resolvedAppId, userRef: ctx.userId, instruction }, ctx, admission);
      }
      return { appId: resolvedAppId, userId: ctx.userId };
    },

    // 023-app-shape US3 — create / upsert a MemoryShare on a
    // personal-class Memory. The caller MUST be the principal
    // (memory.userId) in v1; the Agent-mediated path is deferred.
    createAppKey: async (
      _: unknown,
      { appRef, label }: { appRef: string; label?: string },
      ctx: Context,
    ) => {
      // 007-entity-id-or-urn: appRef may be ID, bare URN, or prefixed URN.
      const { id: resolvedAppId } = await resolveAppRef(ctx.db, appRef);
      const app = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
      // #3277: minting is person-only (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, ruling 0098 A).
      await requireAppKeyIssuer(ctx, app, 'app-key.mint');
      // Raw key format: hdr_app_<64 hex chars> (256 bits of entropy); #5259: one writer, shared with joinAgentTeamHost.
      const material = newAppKeyMaterial();
      const appKey = await withAuthorizedTx(
        ctx,
        [{ kind: 'app', id: resolvedAppId }, ...(app.organizationId
          ? [{ kind: 'org' as const, id: app.organizationId }]
          : [{ kind: 'user' as const, id: app.ownerUserId! }])],
        async (txCtx) => {
          const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
          if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
            throw new Error('App ownership changed; retry key creation');
          }
          await requireAppKeyIssuer(txCtx, current, 'app-key.mint');
        },
        (tx) => createAppKeyRow(tx, { appId: resolvedAppId, label: label ?? null, createdBy: ctx.userId ?? null, material }),
        { afterLock: async (tx) => {
          await lockAppKeyManagerMemberships(tx, ctx, app);
        } },
      );
      return { key: appKey, rawKey: material.rawKey };
    },

    /**
     * #3311 / cor:dmo:050:12 S6: revoking a key is allowed on a holder's instruction, through #3307's one shared
     * check, judged on the holder under the App's anchors. A worker session that is refused (no instruction, not
     * held, host-launched, holder does not manage the App) cannot tell a missing key from an existing one: both
     * answer the one refusal. The record is one team event in the revoke's transaction, none for a key that was
     * already revoked, and it names no key id.
     */
    revokeAppKey: async (_: unknown, { id, instruction }: { id: string; instruction?: ActInstruction | null }, ctx: Context) => {
      const key = await ctx.db.appKey.findUnique({ where: { id }, include: { app: true } });
      if (!key) {
        // A worker session never learns whether the key exists; a person keeps the not-found answer of before.
        if (await callerIsWorkerSession(ctx)) throw authorizationDenied();
        // #5266: typed, as grantAppKeyScope answers it; judged before any write, and it never quotes the id (#5225). The raw
        // findUniqueOrThrow this replaces reached the wire as INTERNAL_SERVER_ERROR.
        throw new GraphQLError('App key not found.', { extensions: { code: 'APP_KEY_NOT_FOUND' } });
      }
      const target = key;
      let admission: ActAdmission = await admitAppManagement(ctx, target.app, authorizationDenied, instruction, undefined, true);
      await withAuthorizedTx(
        ctx,
        [
          { kind: 'app', id: target.app.id },
          ...(target.app.organizationId ? [{ kind: 'org' as const, id: target.app.organizationId }] : []),
          ...(target.app.ownerUserId ? [{ kind: 'user' as const, id: target.app.ownerUserId }] : []),
        ],
        async (txCtx) => {
          admission = await admitAppManagement(txCtx, target.app, authorizationDenied, instruction, admission, true);
        },
        async (tx, txCtx) => {
          if (admission.kind === 'instructed-worker') {
            // Last lock the act takes: the holder's worker and session rows, then the final judgement on them.
            await lockInstructedActRows(tx, [admission.workerId], ctx.sessionId);
            admission = await admitAppManagement(txCtx, target.app, authorizationDenied, instruction, admission, true);
          }
          // A key already revoked keeps its first revocation time and records nothing.
          const ended = await tx.appKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
          if (ended.count === 1) await appendCredentialInstructionEvent(tx, { appId: target.app.id, admission, act: 'app-key.revoke' });
        },
        {
          lockMode: 'exclusive',
          afterLock: async (tx) => {
            if (admission.kind === 'instructed-worker') await lockWorkersForAssignment(tx, [admission.workerId]);
            await lockAppKeyManagerMemberships(tx, ctx, target.app);
          },
        },
      );
      return true;
    },

    // 025-oauth-for-mcp FR-004: mint a user-scoped API key. Self-service
    // only — AppKey-resolved callers (no user in context) MUST be
    // rejected. The raw key is returned exactly once; only the hash is
    // persisted. `createdBy` is the actor's User.id (REV-2 reversal —
    // matches the schema-wide audit-actor convention); `issuedVia` is
    // the issuance identity (portal under sign-in, or inherited from the
    // authenticated minting credential, including oauth:<client_id>).
    createUserApiKey: async (
      _: unknown,
      { label }: { label?: string | null },
      ctx: Context,
    ) => {
      if (!ctx.userId) {
        throw new GraphQLError(
          'createUserApiKey requires a user-scoped credential; AppKey callers cannot mint user keys.',
          { extensions: { code: 'UNAUTHENTICATED' } },
        );
      }
      const surfaceRefusal = oauthSurfaceRefusal(ctx, 'account');
      if (surfaceRefusal) {
        throw new GraphQLError(
          oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential is limited to the MCP surface and cannot create API keys.'),
          { extensions: { code: 'FORBIDDEN', ...surfaceRefusal } },
        );
      }
      // Cap label length to prevent unbounded TEXT writes. The Prisma
      // column is uncapped; 200 chars is plenty for a human-readable
      // display name (e.g., "MacBook Air — Claude Desktop").
      if (label != null && label.length > USER_API_KEY_LABEL_MAX_LEN) {
        throw new GraphQLError(
          `Label exceeds ${USER_API_KEY_LABEL_MAX_LEN}-character limit.`,
          { extensions: { code: 'BAD_USER_INPUT' } },
        );
      }
      // Single insert path shared with the OAuth /token endpoint
      // (FR-015) — both call mintUserApiKey so the prefix, entropy,
      // hashing primitive, and persisted-field shape never drift.
      const { rawKey, userApiKey } = await withAuthorizedTx(
        ctx,
        [{ kind: 'user', id: ctx.userId }],
        async (txCtx) => {
          if (txCtx.userId !== ctx.userId || txCtx.impersonation) {
            throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
          }
        },
        async (tx, txCtx) => {
          // Use the live credential under the user authority anchor, never
          // clientId (the user's identity) or a caller-supplied parent ref.
          const parent = txCtx.apiKeyId ? await tx.userApiKey.findFirst({
            where: { id: txCtx.apiKeyId, userId: txCtx.userId, revokedAt: null },
          }) : null;
          if (txCtx.apiKeyId && !parent) {
            throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
          }
          // Recheck the persisted immutable scope rather than trusting an
          // earlier request/transport projection at this mint boundary.
          const persistedRefusal = parent ? oauthSurfaceRefusal(parent, 'account') : null;
          if (persistedRefusal) {
            throw new GraphQLError('This credential cannot create API keys.', {
              extensions: { code: 'FORBIDDEN', ...persistedRefusal },
            });
          }
          return mintUserApiKeyInTx(tx, {
            userId: txCtx.userId!,
            label: label ?? null,
            createdBy: txCtx.userId!,
            issuedVia: parent ? parent.issuedVia : 'portal',
            mintedByKeyId: parent?.id,
            originSignInId: parent ? undefined : txCtx.signInId ?? null,
          });
        },
      );
      return { userApiKey, rawKey };
    },

    // 025-oauth-for-mcp FR-004: revoke a user-scoped API key. Returns
    // the updated row (D3 — was Boolean! in PR 137). Idempotent on
    // already-revoked keys.
    //
    // **Atomic + no-info-leak design** (PR #145 review):
    // - The exclusive user anchor serializes mints and revocations; the
    //   conditional subtree UPDATE preserves each existing revokedAt.
    // - Scoping the subsequent read to `{ id, userId }` collapses the
    //   cross-user case to NOT_FOUND, closing the id-enumeration
    //   channel that a separate FORBIDDEN branch would have opened
    //   (an attacker with a guess at someone else's key id would
    //   otherwise learn that the id exists).
    revokeUserApiKey: async (
      _: unknown,
      { id }: { id: string },
      ctx: Context,
    ) => {
      if (!ctx.userId) {
        throw new GraphQLError(
          'revokeUserApiKey requires a user-scoped credential; AppKey callers cannot revoke user keys.',
          { extensions: { code: 'UNAUTHENTICATED' } },
        );
      }
      // Revoke the owned key and every recorded descendant atomically.
      // Unknown legacy ancestry remains unknown; no prefix/provenance guess.
      const row = await withAuthorizedTx(
        ctx,
        [{ kind: 'user', id: ctx.userId }],
        async (txCtx) => {
          if (txCtx.userId !== ctx.userId || txCtx.impersonation) {
            throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
          }
        },
        async (tx) => {
          // The exclusive user anchor serializes the complete traversal
          // with every mint. A mint that wins is in this subtree; one that
          // waits rechecks its now-revoked credential before inserting.
          // UNION (rather than UNION ALL) also terminates on corrupt cycles.
          await revokeUserKeySubtree(tx, ctx.userId!, id);
          return tx.userApiKey.findFirst({ where: { id, userId: ctx.userId } });
        },
        { lockMode: 'exclusive' },
      );
      // Read back via findFirst scoped to `{ id, userId }`. If the row
      // is missing, the id is either unknown OR belongs to a different
      // user — collapse both to NOT_FOUND. If present, return it
      // unchanged when already revoked; descendants are still traversed.
      if (!row) {
        throw new GraphQLError('UserApiKey not found.', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return row;
    },

    // #2298: hide (or unhide) one of the caller's own REVOKED keys in the default
    // list. Display state only. Authority, anchor and lock are revokeUserApiKey's:
    // the shared exclusive user anchor serializes hide against revoke, so a hidden
    // ACTIVE key cannot occur, and the `{ id, userId }` scope collapses unknown and
    // foreign ids to NOT_FOUND. Idempotent: the first hiddenAt is kept.
    setUserApiKeyHidden: async (
      _: unknown,
      { id, hidden }: { id: string; hidden: boolean },
      ctx: Context,
    ) => {
      if (!ctx.userId) {
        throw new GraphQLError(
          'setUserApiKeyHidden requires a user-scoped credential; AppKey callers cannot hide user keys.',
          { extensions: { code: 'UNAUTHENTICATED' } },
        );
      }
      const row = await withAuthorizedTx(
        ctx,
        [{ kind: 'user', id: ctx.userId }],
        async (txCtx) => {
          if (txCtx.userId !== ctx.userId || txCtx.impersonation) {
            throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
          }
        },
        async (tx) => {
          // Guarded on the consumed state, so a repeat keeps the original stamp.
          if (hidden) {
            await tx.userApiKey.updateMany({
              where: { id, userId: ctx.userId, revokedAt: { not: null }, hiddenAt: null },
              data: { hiddenAt: new Date() },
            });
          } else {
            await tx.userApiKey.updateMany({
              where: { id, userId: ctx.userId, hiddenAt: { not: null } },
              data: { hiddenAt: null },
            });
          }
          return tx.userApiKey.findFirst({ where: { id, userId: ctx.userId } });
        },
        { lockMode: 'exclusive' },
      );
      if (!row) {
        throw new GraphQLError('UserApiKey not found.', { extensions: { code: 'NOT_FOUND' } });
      }
      if (hidden && !row.revokedAt) {
        throw new GraphQLError('Only a revoked API key can be hidden; revoke it first.', {
          extensions: { code: 'BAD_USER_INPUT', reason: 'KEY_ACTIVE' },
        });
      }
      return row;
    },

    /**
     * #2659 (hrn:node:hadronmemory.com:specs:cor:dmo:070:03; rulings 0004 A, 0005 B, 0006 A, 0007 A): delete one of the
     * caller's own API keys, live or revoked.
     *  - Who (0006): the key's own user as themselves, on the one person gate: never an App key, impersonation, a
     *    worker session in any shape, or a run principal. Unknown and foreign ids are NOT_FOUND, byte-identical, as
     *    revokeUserApiKey answers.
     *  - A live key is revoked first, with its live subtree (cor:aut:010:02 rule 9), in the same transaction, so a
     *    delete never leaves a working credential behind (0004).
     *  - The keys it minted are not deleted and do not refuse it: their link to it is cleared, so they stay, revoked,
     *    with no parent (0005 B). The break is recorded once, in the deletion's record.
     *  - The one append-only UserApiKeyDeletion row (0007): who, which key (id, masked preview), when; no secret, no hash.
     * Serialized with mint, revoke and hide on the user's exclusive authority anchor, so no half state is observable.
     */
    deleteUserApiKey: async (
      _: unknown,
      { id }: { id: string },
      ctx: Context,
    ) => {
      if (!ctx.userId) {
        throw new GraphQLError(
          'deleteUserApiKey requires a user-scoped credential; AppKey callers cannot delete user keys.',
          { extensions: { code: 'UNAUTHENTICATED' } },
        );
      }
      const forbidden = () => new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
      await requirePersonAsThemselves(ctx, forbidden);
      if (ctx.appKeyId) throw forbidden();
      const userId = ctx.userId;
      const record = await withAuthorizedTx(
        ctx,
        [{ kind: 'user', id: userId }],
        async (txCtx) => {
          if (txCtx.userId !== userId || txCtx.impersonation) throw forbidden();
        },
        async (tx) => {
          const key = await tx.userApiKey.findFirst({ where: { id, userId }, select: { id: true, keyPreview: true } });
          if (!key) return null;
          const revokedKeyIds = await revokeUserKeySubtree(tx, userId, id);
          // Every key it minted, whoever's row: the FK (NoAction) refuses the delete while any link remains.
          const minted = await tx.$queryRaw<Array<{ id: string }>>`
            UPDATE user_api_keys SET minted_by_key_id = NULL WHERE minted_by_key_id = ${id} RETURNING id`;
          const row = await tx.userApiKeyDeletion.create({
            data: {
              userId,
              keyId: key.id,
              keyPreview: key.keyPreview,
              revokedKeyIds,
              mintedKeyIds: minted.map((m) => m.id).sort(),
            },
          });
          await tx.userApiKey.delete({ where: { id: key.id } });
          return row;
        },
        { lockMode: 'exclusive' },
      );
      if (!record) {
        throw new GraphQLError('UserApiKey not found.', { extensions: { code: 'NOT_FOUND' } });
      }
      return record;
    },

    // 005-agent-subscription FR-023 + FR-028 + FR-029: revoke a user's
    // AgentSubscription. ADMIN/OWNER of the Agent's owning org only.
    // Side effect: if the user's personal Memory of the Agent has zero
    // nodes, hard-delete it alongside the revocation (FR-029); otherwise
    // retain it (FR-028).
};
