import { isUrnUniqueViolationOf, retryDerivedSlugRace } from '../../../../core/lib/derivedSlug.js';
import { resolveAppInstallation, listAppInstallations } from '../../../lib/appInstallations.js';
/**
 * App-scoped memory mutations — add a memory to an App.
 *
 * `createMemory` (resolvers.mutation.memory.ts) deliberately creates only
 * FREE-STANDING memories (app_id / agent stay NULL) and rejects class='app'.
 * The mutations below are the explicit, caller-invokable way to add every
 * App-associable memory class to a chosen App:
 *
 *   - createAppMemory (#2661, #2843) — new tenant-managed app-class creation without
 *     selecting an Agent; no existing memory attachment.
 *   - createMemoryInApp — create a new memory born App-scoped (app | knowledge |
 *     personal | private).
 *   - attachMemoryToApp — bind an existing free-standing personal/private memory
 *     to an App (an app-class memory can't exist free-standing, so it has
 *     nothing to attach).
 *
 * Split auth model (matches the App membership model, cf. requireAiConfigPicker
 * Access):
 *   - class='app' and class='knowledge' are shared data → App tenant owner
 *     (user owner or org OWNER/ADMIN). #653: an app-scoped knowledge memory is App-internal
 *     shared reference content — it is linked to the App's agent (AgentMemoryItem)
 *     so agents read it via the App surface, and is excluded from every org-wide
 *     read/write grant (getOrgReadableMemoryIds / requireMemoryWriteAccess).
 *   - personal/private are the CALLER'S OWN memory → App membership is the bar
 *     (an App member who is neither org admin nor App owner may still add their
 *     own memory). The caller always owns the resulting personal/private row.
 *
 * No schema/constraint change: the existing CHECKs (chk_memory_class_app_id,
 * chk_personal_visibility_user, chk_memory_personal_agent_id,
 * chk_memory_visibility_class) already permit these rows — we just set the
 * columns correctly per class.
 */
import { GraphQLError } from 'graphql';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { admitOperationRate } from '../../../../auth/lib/rateLimit/index.js';
import { transportRateIdentity } from '../../../../auth/lib/rateLimit/identity.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { mintMemoryUrnV2 } from '../../../../core/lib/mintMemoryUrnV2.js';
import { Prisma, type EmbeddingSource } from '../../../../../generated/prisma/index.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';
import { type InputJsonValue } from '../../../../../generated/prisma/runtime/library.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../lib/auth/workerRead.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { agentSlugFromUrn, normalizeUrnForLookup } from '../../../../../shared/lib/urn.js';
import { refusedAppUserMemoryPrincipal, heldAppUserMemoryClasses, isUserOwnerOfApp } from './appUserMemoryEligibility.js';
import { appUserMemorySlug, APP_USER_MEMORY_MAX_TAIL } from '../../../lib/appUserMemoryName.js';
import { withFsProjectionRollback } from '../../../../core/lib/fsProjectionRollback.js';
import { reclaimTombstonedMemory } from '../../../../core/lib/memoryReclaim.js';
import { isMemoryRemovalRefusal } from '../../../../core/lib/guardMoments.js';
import { assertStorableText } from '../../../../../shared/lib/unstorableTextInput.js';
import { assertNoReservedJsonKey } from '../../../../../shared/lib/jsonKeyReserved.js';
import { MemoryNotFoundError } from '../../../../core/lib/asset/gate.js';
import { managesApp } from '../../../lib/auth/appManagement.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { type Context, holdsContentReadIndependently, memoryIdsHeldIndependently, requireOrgRole, requireOwnerOrOrgRole, MEMORY_INCLUDE, concealUnreadableDenial, withoutRequestCaches, deriveMemorySlug } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';

/** App-associable memory classes (the DB CHECK forbids app_id only on system). */
type AppMemoryClass = 'app' | 'knowledge' | 'personal' | 'private';

/**
 * Load the target App, reject an uninstalled one, and enforce the class-split
 * authorization. Returns the loaded App (id, urn, tenant owner, and the
 * org's urn — eagerly loaded so the createMemoryInApp URN derivation needs no
 * second query).
 */
async function loadAppAndAuthorize(
  ctx: Context,
  appRef: string,
  klass: AppMemoryClass,
): Promise<{
  id: string;
  urn: string;
  organizationId: string | null;
  ownerUserId: string | null;
  organizationUrn: string | null;
}> {
  const { id: appId } = await resolveAppRef(ctx.db, appRef);
  const app = await ctx.db.app.findUniqueOrThrow({
    where: { id: appId },
    select: {
      id: true,
      urn: true,
      organizationId: true,
      ownerUserId: true,
      uninstalledAt: true,
      organization: { select: { urn: true } },
    },
  });
  // resolveAppRef filters uninstalledAt on the URN path but NOT the ID path —
  // re-check explicitly (mirrors installAgentIntoAppCore).
  if (app.uninstalledAt) {
    throw new GraphQLError('This App has been uninstalled and cannot be written to.', {
      extensions: { code: 'APP_UNINSTALLED' },
    });
  }

  if (klass === 'app' || klass === 'knowledge') {
    // Shared data (deployment config / reference knowledge) — org-management.
    await requireOwnerOrOrgRole(ctx, app, 'ADMIN');
  } else {
    // personal/private: the caller OWNS the resulting memory, so App membership
    // is the bar (not org admin) and the membership must be genuine — no
    // platform-admin bypass, or a non-member could own an app-scoped row.
    if (!ctx.userId) {
      throw new GraphQLError(
        'Adding a personal/private memory to an App requires an authenticated user (the creator is the owner).',
        { extensions: { code: 'UNAUTHENTICATED' } },
      );
    }
    const membership = await ctx.db.appMember.findUnique({
      where: { appId_userId: { appId: app.id, userId: ctx.userId } },
    });
    // #5186 (cor:dmo:060:20 S12, gate answer on open item 5): the signed-in user-owner of a user-owned App is "the person"
    // of their own memory with no membership row; the row cannot be load-bearing for the one principal the ruling includes.
    if (!membership && !isUserOwnerOfApp(app, ctx.userId)) {
      throw new GraphQLError(
        'You must be a member of this App to add a personal/private memory to it.',
        { extensions: { code: 'FORBIDDEN' } },
      );
    }
  }
  return {
    id: app.id,
    urn: app.urn,
    organizationId: app.organizationId,
    ownerUserId: app.ownerUserId,
    organizationUrn: app.organization?.urn ?? null,
  };
}

/** Resolve the agent and assert it is installed in the App (single query). */
async function resolveInstalledAgent(
  ctx: Context,
  appId: string,
  agentRef: string,
): Promise<{ id: string; urn: string }> {
  // #1946 (ruling A): "no such Agent" answers exactly as "not installed in
  // this App" — one answer, no id.
  const notInstalled = () => new GraphQLError('That Agent is not installed in this App.', {
    extensions: { code: 'AGENT_NOT_INSTALLED' },
  });
  let agentId: string;
  try {
    ({ id: agentId } = await resolveAgentRef(ctx.db, agentRef));
  } catch (e) {
    if (e instanceof AgentNotFoundError) throw notInstalled();
    throw e;
  }
  // Resolve physical or derived membership through the shared installation
  // source, which also supplies the Agent identity used below.
  const appAgent = await resolveAppInstallation(ctx.db, appId, agentId);
  if (!appAgent) throw notInstalled();
  return appAgent.agent;
}

/**
 * #1573: an App-scoped memory write is an authority write. `createMemoryInApp`
 * (an `AgentMemoryItem` read link, or a personal/private memory pivoted on the
 * App's agent) and `attachMemoryToApp` (scoping a user's memory to the App and
 * its agent) both decide from the caller's App role or membership and from the
 * agent's install. Run the gate and the write in ONE anchored transaction,
 * holding the App, its owner (org or user), and the agent, the anchors their
 * revokers take exclusively (`removeAppMember`, `deleteApp`, uninstall,
 * `revokeAgentOrgGrant`). Inside it the App owner tuple is compared with the
 * locked row, the class gate re-runs on `txCtx`, and the install must still be
 * LIVE and licensed (`isAgentInstalledAndLicensed`): a retained AppAgent
 * pointer alone is not authority (#1526).
 */
async function withAppMemoryAuthorityTx<T>(
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
  agentId: string,
  klass: AppMemoryClass,
  write: (tx: Prisma.TransactionClient, txCtx: Context) => Promise<T>,
): Promise<T> {
  return withAuthorizedTx(
    ctx,
    [
      { kind: 'app', id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
      { kind: 'agent', id: agentId },
    ],
    async (txCtx) => {
      const locked = await loadAppAndAuthorize(txCtx, app.id, klass);
      if (locked.organizationId !== app.organizationId || locked.ownerUserId !== app.ownerUserId) {
        throw new Error('App ownership changed; retry the operation');
      }
      if (!(await isAgentInstalledAndLicensed(txCtx.db, app.id, agentId))) {
        throw new GraphQLError('That Agent is not installed in this App.', {
          extensions: { code: 'AGENT_NOT_INSTALLED' },
        });
      }
    },
    write,
  );
}

/** #2843 / cor:acl:010:01: a user tenant's ACTUAL owner, or the existing org ADMIN gate; no user-App platform bypass. */
async function requireAppMemoryCreator(ctx: Context, app: { organizationId: string | null; ownerUserId: string | null }): Promise<void> {
  if (app.organizationId) await requireOrgRole(ctx, app.organizationId, 'ADMIN');
  else if (!ctx.userId || app.ownerUserId !== ctx.userId) throw authorizationDenied();
}


/** #5183: a collision answer for a personal/private memory carries no URN: the holder may not be the caller's. */
export function conflictWithoutUrn(): GraphQLError {
  return new GraphQLError('That memory name is taken. Try again.', { extensions: { code: 'MEMORY_URN_CONFLICT' } });
}

/**
 * Remove every one of the caller's own tombstones in `ids`, all or none. A tombstone the reclaim refuses because a module
 * holds it (it contains a question, QUESTION_CONTAINED, or a protected minted spec, SPEC_MINTED_PERMANENT: the refusals of
 * `core`'s moment "before a memory is removed") answers false with nothing removed: a savepoint undoes any tombstone
 * already removed. Any other error undoes the savepoint too, then rethrows.
 */
async function reclaimAllOrKeep(tx: Prisma.TransactionClient, ids: string[], userId: string): Promise<boolean> {
  await tx.$executeRaw`SAVEPOINT app_user_memory_reclaim`;
  try {
    for (const id of [...ids].sort((x, y) => x.localeCompare(y))) await reclaimTombstonedMemory(tx, id, [userId]);
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT app_user_memory_reclaim`;
    if (isMemoryRemovalRefusal(e)) return false;
    throw e;
  }
  await tx.$executeRaw`RELEASE SAVEPOINT app_user_memory_reclaim`;
  return true;
}

/** A P2002 whose violated unique is the memory URN (Prisma reports the column list, or the index name, in meta.target). */
export function isUrnUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false;
  const target = err.meta?.target;
  const names = Array.isArray(target) ? target.map(String) : [String(target ?? '')];
  // Exactly the memories.urn unique: the column list or its index name. A substring match would also take another constraint (e.g. a legacy_urn one).
  return names.some((n) => n === 'urn' || n === 'memories_urn_key');
}

type UrnBlocker = { id: string; userId: string | null; appId: string | null; class: string; deletedAt: Date | null };

/**
 * #5183: every memory that holds `urn` as its `urn` or `legacyUrn` (live or soft-deleted) or that an alias row of type
 * MEMORY points the URN at. The mint takes a candidate only when this list is empty, or holds only the caller's own
 * soft-deleted memory of the same App and class, which the caller reclaims.
 */
async function findUrnBlockers(tx: Prisma.TransactionClient, urn: string): Promise<UrnBlocker[]> {
  const select = { id: true, userId: true, appId: true, class: true, deletedAt: true } as const;
  const direct = await tx.memory.findMany({ where: { OR: [{ urn }, { legacyUrn: urn }] }, select });
  const aliases = await tx.urnAlias.findMany({
    where: { urn: normalizeUrnForLookup(urn), entityType: 'MEMORY' },
    select: { entityId: true },
  });
  const known = new Set(direct.map((m) => m.id));
  const viaAlias = aliases.filter((a) => !known.has(a.entityId)).map((a) => a.entityId);
  const aliased = viaAlias.length > 0 ? await tx.memory.findMany({ where: { id: { in: viaAlias } }, select }) : [];
  // An alias whose memory row no longer exists (hard-deleted, e.g. reclaimed) resolves to nothing: it is not a holder.
  return [...direct, ...aliased];
}

/**
 * #5183 (cor:dmo:060:20): the derived address of a person's personal or private memory in an App: the first free
 * `<handle>:<app>-<handle>-<class>[-n]` whose only holders, if any, are the person's OWN soft-deleted memory of this App
 * and class (reclaimed to make room, R6). Run inside the authority transaction after the caller's app_members row is
 * locked and the one-per-class count is judged, so a handle or App rename that won the race is seen. Shared by
 * createMemoryInApp and, #5027, startChat's Agent default home. No free tail is the URN-free conflict answer.
 */
export async function mintAppUserMemoryAddress(
  tx: Prisma.TransactionClient,
  appId: string,
  userId: string,
  klass: 'personal' | 'private',
): Promise<{ urn: string; name: string }> {
  const lockedApp = await tx.app.findUniqueOrThrow({ where: { id: appId }, select: { urn: true } });
  const owner = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { handle: true } });
  const appSlug = lockedApp.urn.split(':').pop()!;
  for (let n = 1; n <= APP_USER_MEMORY_MAX_TAIL; n++) {
    const candidate = appUserMemorySlug({ appSlug, handle: owner.handle, memoryClass: klass }, n);
    const urn = `${owner.handle}:${candidate}`;
    const blockers = await findUrnBlockers(tx, urn);
    if (blockers.length > 0) {
      // Taken, unless every holder is the caller's OWN soft-deleted memory of this App and class (R6): that row is
      // removed to make room. Any other holder (another user's tombstone included) is taken, and nothing of it is touched.
      const ownTombstones = blockers.filter((b) =>
        b.deletedAt !== null && b.userId === userId && b.appId === appId && b.class === klass);
      if (ownTombstones.length !== blockers.length) continue;
      // A tombstone the reclaim refuses to remove keeps its address: that candidate is taken and the next tail is
      // tried, so a name collision never refuses (R2).
      if (!(await reclaimAllOrKeep(tx, ownTombstones.map((b) => b.id), userId))) continue;
    }
    return { urn, name: candidate };
  }
  throw conflictWithoutUrn();
}

/** #5670 (cor:dmo:060:22, D-2026-12-01-R2): the classes whose detach an administrator of the memory's organization may do. */
const ORG_ADMIN_DETACH_CLASSES = ['knowledge', 'group', 'app'] as const;

export const appMemoryMutations = {
  /**
   * #2661 / cor:acl:010:01: NEW free-standing app memory, not an Agent's
   * install memory. #2843 admits the user-owned App's actual owner as ruled
   * by D2; org Apps keep the shared ADMIN gate. Only a person acting as
   * themselves creates. App/tenant anchors fence ownership, uninstall and revocation.
   */
  createAppMemory: async (
    _: unknown,
    { appRef, name, shortDescription, description, tags }: {
      appRef: string; name: string; shortDescription?: string; description?: string; tags?: string[];
    },
    ctx: Context,
  ) => {
    if (!ctx.userId || ctx.appKeyId || ctx.sessionId || ctx.sessionBindingRefused || ctx.impersonation || isRunPrincipal(ctx)) {
      throw authorizationDenied();
    }
    let id: string;
    try { ({ id } = await resolveAppRef(ctx.db, appRef)); }
    catch (error) {
      // #2843: a stranger and an unknown/deleted App have one public answer.
      // #4893: the whole shared resolution list folds — a malformed ref is the same answer.
      if (isAppRefResolutionFailure(error)) throw authorizationDenied();
      throw error;
    }
    const observed = await ctx.db.app.findUniqueOrThrow({ where: { id } });
    if (observed.deletedAt || observed.uninstalledAt) throw authorizationDenied();
    await requireAppMemoryCreator(ctx, observed);
    if (!name.trim()) throw new GraphQLError('Memory name must not be empty.', { extensions: { code: 'BAD_USER_INPUT' } });
    // #5149: the name's only refusals besides empty, after authorization and before any write.
    const desiredSlug = deriveMemorySlug(name);
    assertStorableText({ shortDescription, description, tags }); // #4106: caller text, refused typed before any write
    // #5300 item 1: the slug is derived from the name, so a create that loses the race for it (P2002 on memories.urn)
    // runs again in a fresh transaction, whose mint sees the winner and aliases past it (cor:urn:010:01: never refuses).
    // The GraphQL argument contract has no supplied slug; derivedSlugRace5300.test.ts pins that assumption.
    return retryDerivedSlugRace(true, (e) => isUrnUniqueViolationOf(e, ['Memory']), () => withFsProjectionRollback(() => withAuthorizedTx(ctx, [
      ...(observed.organizationId ? [{ kind: 'org' as const, id: observed.organizationId }] : []),
      ...(observed.ownerUserId ? [{ kind: 'user' as const, id: observed.ownerUserId }] : []),
      { kind: 'app', id },
    ], async txCtx => {
      const current = await txCtx.db.app.findUniqueOrThrow({ where: { id } });
      if (current.organizationId !== observed.organizationId || current.ownerUserId !== observed.ownerUserId) {
        throw authorizationDenied();
      }
      await requireAppMemoryCreator(txCtx, current);
      // Uninstall takes the App anchor exclusively. Its committed removal is
      // observed here after any wait, and cannot pass this writer until commit.
      const installed = (await listAppInstallations(txCtx.db, id))[0];
      if (!installed) throw new GraphQLError('This App has no Agent installed.', {
        extensions: { code: 'AGENT_NOT_INSTALLED' },
      });
    }, async tx => {
      // Reload the canonical name after any anchor wait (e.g. an owner rename).
      const locked = await tx.app.findUniqueOrThrow({ where: { id } });
      // Same flat tenant root as createMemoryInApp; ownerUserId is tenancy, not a personal pivot.
      const root = locked.organizationId
        ? (await tx.organization.findUniqueOrThrow({ where: { id: locked.organizationId }, select: { urn: true } })).urn
        : locked.urn.split(':')[0]!;
      const urn = await mintMemoryUrnV2(tx, {
        root, desiredSlug, authorRoot: locked.urn.split(':').pop()!,
      });
      const memory = await tx.memory.create({ data: {
        id: generateId(), organizationId: observed.organizationId, ownerUserId: observed.ownerUserId, appId: id,
        urn, name, shortDescription, description, tags: tags ?? [], class: 'app',
        visibility: null, isInstallMemory: false, installOfAgentId: null,
        createdBy: ctx.userId,
      }, include: MEMORY_INCLUDE });
      // #3952 (R11): no root node on create. The memory row is this door's ONLY write: no org defaults, owner or
      // member row, agent grant or audit row follows it, so there is no later step whose failure needs a rollback pin
      // (resolvers.noRootNode3952.test.ts pins the doors that do have one). A write added after this row needs that pin.
      return memory;
    })));
  },

  createMemoryInApp: async (
    _: unknown,
    {
      appRef,
      agentRef,
      memoryClass,
      name,
      shortDescription,
      description,
      data,
      tags,
      vectorIndexEnabled,
      embeddingSource,
      maxRevCount,
    }: {
      appRef: string;
      agentRef: string;
      memoryClass: string;
      name?: string | null;
      shortDescription?: string;
      description?: string;
      data?: unknown;
      tags?: string[];
      vectorIndexEnabled?: boolean;
      embeddingSource?: EmbeddingSource;
      maxRevCount?: number | null;
    },
    ctx: Context,
  ) => {
    if (
      memoryClass !== 'app' &&
      memoryClass !== 'knowledge' &&
      memoryClass !== 'personal' &&
      memoryClass !== 'private'
    ) {
      throw new GraphQLError(
        `createMemoryInApp does not accept class='${memoryClass}'. Only ` +
          `'app', 'knowledge', 'personal', and 'private' can be scoped to an App.`,
        { extensions: { code: 'UNSUPPORTED_MEMORY_CLASS' } },
      );
    }
    const appMemoryClass = memoryClass as AppMemoryClass;

    // #621 — friendly guard mirroring chk_memory_max_rev_count_positive.
    if (maxRevCount === null || (maxRevCount !== undefined && maxRevCount < 1)) {
      throw new GraphQLError('maxRevCount must be at least 1.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }

    const isUserOwned = appMemoryClass === 'personal' || appMemoryClass === 'private';
    // #5183 (cor:dmo:060:20 S12, "Person only"): only the signed-in member acting as themselves creates a personal or
    // private memory. A run principal (even one carrying the member's user id), a worker session, a refused session
    // binding, an App key and an impersonation are refused the way createAppMemory refuses them, before any read of
    // the App. No user id at all keeps its own UNAUTHENTICATED answer from the class gate below.
    if (isUserOwned && ctx.userId && refusedAppUserMemoryPrincipal(ctx)) {
      throw authorizationDenied();
    }

    const app = await loadAppAndAuthorize(ctx, appRef, appMemoryClass);
    const agent = await resolveInstalledAgent(ctx, app.id, agentRef);
    // #5183: a personal or private memory's slug and display name are derived by the server; `name` sets neither and
    // is not judged. app and knowledge keep the caller's name, so a missing one is refused after the gates.
    let slug = '';
    if (!isUserOwned) {
      if (name == null) {
        throw new GraphQLError('A name is required for an app or knowledge memory.', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      // #5149: the name's only refusals, after the gates and before any create (#5203 S3 removed the tombstone reclaim).
      slug = deriveMemorySlug(name);
    }
    assertStorableText({ shortDescription, description, tags }); // #4106: caller text, refused typed before any write
    assertNoReservedJsonKey({ data }); // #5733: a `__proto__` key cannot be stored; after the gates, before any write
    const agentSlug = agentSlugFromUrn(agent.urn);

    // The write shared by both paths: the row's columns are the caller's, `urn`/`name`/tenancy/marker come from the path.
    const createRow = async (
      tx: Prisma.TransactionClient,
      address: { urn: string; name: string; organizationId: string | null; ownerUserId: string | null; appUserMemory: boolean },
    ) => {
      const created = await tx.memory.create({
        data: {
          id: generateId(),
          organizationId: address.organizationId,
          ownerUserId: address.ownerUserId,
          urn: address.urn,
          name: address.name,
          appUserMemory: address.appUserMemory,
          shortDescription,
          description,
          ...(data !== undefined ? { data: data as InputJsonValue } : {}),
          tags: tags ?? [],
          // visibility: NULL for app/personal/private; ORGANIZATION for an
          // app-scoped knowledge memory (chk_memory_visibility_class permits a
          // non-null visibility only for knowledge/group). Access is App-scoped
          // regardless — #653 excludes app-scoped rows from org-visibility grants.
          visibility: appMemoryClass === 'knowledge' ? 'ORGANIZATION' : null,
          class: appMemoryClass,
          appId: app.id,
          // app/knowledge have no strict user owner or agent pivot;
          // personal/private carry the (app, user, agent) pivot required
          // by chk_memory_personal_agent_id + chk_personal_visibility_user.
          userMemoryOfAgentId: isUserOwned ? agent.id : null,
          userId: isUserOwned ? ctx.userId : null,
          vectorIndexEnabled: vectorIndexEnabled ?? false,
          ...(embeddingSource != null ? { embeddingSource } : {}),
          ...(maxRevCount != null ? { maxRevCount } : {}),
          createdBy: ctx.userId ?? ctx.clientId ?? null,
        },
        include: MEMORY_INCLUDE,
      });
      // #653: link an app-scoped knowledge memory to the App's agent so it is
      // readable via the App surface (getAppMemoryAccess → READ_ONLY). Nothing
      // else grants read on it — it is excluded from every org-wide gate, so this
      // link is the ONLY read path (besides platform ADMIN/OWNER). role='read':
      // agents read this reference content; writes stay with the org admin.
      // #1573: written in the same anchored transaction as the memory.
      if (appMemoryClass === 'knowledge') {
        await tx.agentMemoryItem.create({
          data: {
            id: generateId(),
            agentId: agent.id,
            memoryId: created.id,
            role: 'read',
            createdBy: ctx.userId ?? ctx.clientId ?? null,
          },
        });
      }
      // #3952 (R11): no root node on create.
      return created;
    };

    if (isUserOwned) {
      // #5183: a personal or private memory is always the person's own: owner and tenant are the user, the URN roots
      // on their handle. One live marked memory per (App, user, class); the name is derived INSIDE the authority
      // transaction, after every wait, so a handle or App rename that won the race is seen.
      const userOwnedClass = appMemoryClass as 'personal' | 'private';
      // A concurrent create in ANOTHER App of the same slug can take our candidate between the probe and the insert
      // (the two lock different member rows). The loser re-runs the whole transaction and takes the next tail:
      // a name collision never refuses (R2).
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await withFsProjectionRollback(() => withAppMemoryAuthorityTx(ctx, app, agent.id, appMemoryClass, async (tx) => {
            // Lock order: advisory anchors, org/user/App/Agent rows FOR SHARE (the helper), then the caller's
            // app_members row, then an own tombstone row. A merge holds the users rows first, so this never
            // takes app_members before the helper.
            const member = await tx.$queryRaw<Array<{ user_id: string }>>`
              SELECT user_id FROM app_members WHERE app_id = ${app.id} AND user_id = ${ctx.userId!} FOR UPDATE`;
            if (member.length === 0) {
              // #5186: the user-owner of a user-owned App with no row serializes on a transaction advisory lock keyed on
              // (App, user), never an upgrade of the shared lock on their own users row (deadlock avoidance). The class
              // count below is a new statement after it, so a create that committed while we waited is seen.
              if (!isUserOwnerOfApp(app, ctx.userId!)) {
                throw new GraphQLError(
                  'You must be a member of this App to add a personal/private memory to it.',
                  { extensions: { code: 'FORBIDDEN' } },
                );
              }
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'app-user-memory:' + app.id}), hashtext(${ctx.userId!}))`;
            }
            // A new statement after the lock: READ COMMITTED sees a winner that committed while we waited.
            if ((await heldAppUserMemoryClasses(tx, app.id, ctx.userId!)).includes(userOwnedClass)) {
              throw new GraphQLError(
                `You already have a ${appMemoryClass} memory in this App.`,
                { extensions: { code: 'APP_USER_MEMORY_ALREADY_EXISTS', memoryClass: appMemoryClass } },
              );
            }
            const address = await mintAppUserMemoryAddress(tx, app.id, ctx.userId!, userOwnedClass);
            return createRow(tx, { ...address, organizationId: null, ownerUserId: ctx.userId!, appUserMemory: true });
          }));
        } catch (err) {
          // Only a collision on the URN is a name collision: any other unique violation is a real fault.
          if (isUrnUniqueViolation(err)) {
            if (attempt < 2) continue;
            throw conflictWithoutUrn();
          }
          throw err;
        }
      }
      // Unreachable: the last attempt returns or throws. Kept so the function's return type is total.
      throw conflictWithoutUrn();
    }

    // app / knowledge: unchanged. URN uses a registered role marker so :↔:: canonicalization stays correct
    // (MEMORY_ROLE_MARKERS). app-class is shared and name-addressable, hung under
    // the App URN (distinct from the runtime `:shared` memory); a duplicate name
    // is a real conflict.
    // #697 Stage 3: mint a FLAT single-atom v2 urn (`<root>:<slug>`). The
    // app-user/app-mem scope lives in the row columns (class/appId/userId/
    // userMemoryOfAgentId), not the URN path, so node URNs in the memory
    // round-trip through splitNodeUrn. Root is the owning org or user (from
    // the App URN); the Memory inherits the matching tenant-owner column.
    const memRoot = app.organizationUrn ?? app.urn.split(':')[0]!;
    // #5203 S3: the slug is derived from the name and never refuses (hrn:node:hadronmemory.com:specs:cor:urn:010:01). A
    // deleted holder of it is not reclaimed: the mint aliases past it like a live one, which keeps the deleted memory
    // restorable. That is the #5203 gate's choice (answers, section 3), not spec text; the personal and private classes
    // follow hrn:node:hadronmemory.com:specs:cor:dmo:060:20 R6 (the caller's own tombstone is reused) on the path above. A collision, live or deleted, DETERMINISTICALLY aliases (`<slug>-<agent>`)
    // via mintLocalSlug, and so does a reserved word, so two apps/agents in one org can each name a memory the same
    // (they differ by the `appId`/agent columns). The personal and private classes take the #5183 path above.
    const desiredSlug = slug;
    // #5300 item 1: a concurrent create that claims the just-minted URN between the mint's probe and this insert no
    // longer refuses (it answered MEMORY_URN_CONFLICT): the create runs again in a fresh transaction and the mint,
    // seeing the winner, aliases past it (cor:urn:010:01: a derivation never refuses).
    const memory = await retryDerivedSlugRace(true, (e) => isUrnUniqueViolationOf(e, ['Memory']), async () => {
      const memoryUrn = await mintMemoryUrnV2(ctx.db, {
        root: memRoot,
        desiredSlug,
        authorRoot: agentSlug,
      });
      return withFsProjectionRollback(() => withAppMemoryAuthorityTx(ctx, app, agent.id, appMemoryClass, async (tx) =>
        createRow(tx, {
          urn: memoryUrn, name: name!, organizationId: app.organizationId, ownerUserId: app.ownerUserId, appUserMemory: false,
        })));
    });

    return memory;
  },

  /**
   * #5185 (A3 of #5182; cor:dmo:060:20, "An attached memory"): LINK a memory the caller can read to an App. The memory row is not
   * written. The link reads nothing on its own (cor:dmo:060:22): the App's key and userless runs read the memory as they would
   * unlinked, an outside memory only through a `memory.read` grant (#5321, `src/modules/platform/lib/grants/readGrant.ts`), the App's own shared
   * memories as before (#5398); `src/modules/platform/lib/appMemoryLinks.ts` judges only whether the link stands.
   * `agentRef` is accepted and ignored so deployed clients keep working.
   *
   * Judged top to bottom before any write, and again inside the authority transaction:
   *   person only (UNAUTHENTICATED / FORBIDDEN) -> memory unknown, deleted or unreadable in the caller's OWN right (one
   *   MEMORY_NOT_FOUND) -> class `system` (UNSUPPORTED_MEMORY_CLASS) -> App unknown, deleted, or the caller neither a member nor
   *   the owner of a user-owned App (#5584) (one FORBIDDEN) -> uninstalled App (APP_UNINSTALLED). A link already held is
   *   success with nothing written.
   */
  attachMemoryToApp: async (
    _: unknown,
    { memoryRef, appRef }: { memoryRef: string; appRef: string; agentRef?: string | null },
    ctx: Context,
  ) => {
    if (!ctx.userId) {
      throw new GraphQLError('Attaching a memory to an App requires a signed-in user.', { extensions: { code: 'UNAUTHENTICATED' } });
    }
    if (ctx.appKeyId || ctx.sessionId || ctx.sessionBindingRefused || ctx.impersonation || isRunPrincipal(ctx)) {
      throw authorizationDenied();
    }
    const { id: memoryId } = await resolveMemoryRef(ctx.db, memoryRef);
    const memory = await ctx.db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { class: true } });
    const notFound = () => new MemoryNotFoundError(memoryRef);
    if (!(await holdsContentReadIndependently(ctx, memoryId))) throw notFound();
    if (memory.class === 'system') {
      throw new GraphQLError('A system memory cannot be attached to an App.', {
        extensions: { code: 'UNSUPPORTED_MEMORY_CLASS', memoryClass: 'system' },
      });
    }
    const app = await resolveAttachApp(ctx, appRef);
    const anchors = (memoryOwner: { organizationId: string | null; ownerUserId: string | null; userId: string | null }) => [
      { kind: 'app' as const, id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
      { kind: 'memory' as const, id: memoryId },
      ...(memoryOwner.organizationId ? [{ kind: 'org' as const, id: memoryOwner.organizationId }] : []),
      ...(memoryOwner.ownerUserId ? [{ kind: 'user' as const, id: memoryOwner.ownerUserId }] : []),
      ...(memoryOwner.userId ? [{ kind: 'user' as const, id: memoryOwner.userId }] : []),
    ];
    const owner = await ctx.db.memory.findUniqueOrThrow({
      where: { id: memoryId }, select: { organizationId: true, ownerUserId: true, userId: true },
    });
    // The anchors fence a transfer, an App delete and the loss of membership: the second of two such writers waits here, and
    // the judgement below is repeated on the transaction's own view.
    return withAuthorizedTx(
      ctx,
      anchors(owner),
      async (txCtx) => {
        const live = await txCtx.db.memory.findFirst({ where: { id: memoryId, deletedAt: null }, select: { class: true } });
        if (!live || !(await holdsContentReadIndependently(withoutRequestCaches(txCtx, txCtx.db), memoryId))) throw notFound();
        if (live.class === 'system') {
          throw new GraphQLError('A system memory cannot be attached to an App.', {
            extensions: { code: 'UNSUPPORTED_MEMORY_CLASS', memoryClass: 'system' },
          });
        }
        // The App, re-read under its anchor: a delete or an uninstall that committed while this waited ends the attach.
        // Its owner columns are re-read here too: a transfer fenced by the App anchor ends the old owner's admission (#5584).
        const liveApp = await txCtx.db.app.findUnique({
          where: { id: app.id }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
        });
        if (!liveApp || liveApp.deletedAt) throw authorizationDenied();
        await requireAttachAccess(txCtx, liveApp);
        if (liveApp.uninstalledAt) {
          throw new GraphQLError('This App has been uninstalled and cannot be written to.', { extensions: { code: 'APP_UNINSTALLED' } });
        }
      },
      async (tx) => {
        await tx.appMemoryLink.createMany({
          data: [{ appId: app.id, memoryId, attachedBy: ctx.userId! }],
          skipDuplicates: true,
        });
        return tx.memory.findUniqueOrThrow({ where: { id: memoryId }, include: MEMORY_INCLUDE });
      },
      // The anchor would refuse a deleted or uninstalled App with its own FORBIDDEN; the judgement above answers it, so a
      // member of an uninstalled App still gets APP_UNINSTALLED (table row 6) when the uninstall lands during the wait.
      { allowInactiveApp: true },
    );
  },

  /**
   * #5185: remove links, never the memory. The attacher removes their own link (even after losing read); the memory's strict
   * owner, the person who manages the App and (#5670) an administrator of the memory's organization, for its shared classes
   * only (`ORG_ADMIN_DETACH_CLASSES`), remove every link of that memory in that App. A caller with no authority over
   * the link gets FORBIDDEN when they can read the memory and MEMORY_NOT_FOUND when they cannot (the same answer as an
   * unknown memory); an unknown or deleted App answers like that too (the memory is judged first, so the App side is no existence
   * oracle). No link to remove is success. The links of a soft-deleted memory cannot be detached (the anchor refuses it); they sit
   * inert until the memory is restored or hard-deleted.
   */
  detachMemoryFromApp: async (
    _: unknown,
    { memoryRef, appRef }: { memoryRef: string; appRef: string },
    ctx: Context,
  ) => {
    if (!ctx.userId) {
      throw new GraphQLError('Detaching a memory from an App requires a signed-in user.', { extensions: { code: 'UNAUTHENTICATED' } });
    }
    if (ctx.appKeyId || ctx.sessionId || ctx.sessionBindingRefused || ctx.impersonation || isRunPrincipal(ctx)) {
      throw authorizationDenied();
    }
    // The memory first, as attach does: a caller who cannot read it gets the missing-memory answer whatever the App, so the
    // App-side answer is never an existence oracle for someone who has nothing to do with the memory.
    const { id: memoryId } = await resolveMemoryRef(ctx.db, memoryRef);
    const missingApp = async (): Promise<never> => {
      if (await holdsContentReadIndependently(ctx, memoryId)) throw authorizationDenied();
      throw new MemoryNotFoundError(memoryRef);
    };
    let appId: string;
    try { ({ id: appId } = await resolveAppRef(ctx.db, appRef)); }
    catch (error) {
      if (isAppRefResolutionFailure(error)) return missingApp();
      throw error;
    }
    const app = await ctx.db.app.findUniqueOrThrow({
      where: { id: appId }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true },
    });
    if (app.deletedAt) return missingApp();
    const first = await ctx.db.memory.findUniqueOrThrow({
      where: { id: memoryId }, select: { organizationId: true, ownerUserId: true, userId: true },
    });
    const notFound = () => new MemoryNotFoundError(memoryRef);
    // Judged on the rows as the given context sees them (inside the transaction: re-read, never the pre-lock copies).
    //   owner:    the memory's owner, the person who manages the App, or (#5670, ruling D-2026-12-01-R2, cor:dmo:060:22) an
    //             administrator of the memory's organization when the memory is one of its SHARED classes (knowledge,
    //             group, app; never personal or private, even one anchored in that organization): every link of that
    //             memory in that App
    //   attacher: only their own link
    const authority = async (c: Context): Promise<'owner' | 'attacher' | null> => {
      const memory = await c.db.memory.findUnique({ where: { id: memoryId }, select: { organizationId: true, ownerUserId: true, userId: true, deletedAt: true, class: true } });
      const currentApp = await c.db.app.findUnique({ where: { id: appId }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } });
      if (!memory || memory.deletedAt || !currentApp || currentApp.deletedAt) return null;
      if (memory.userId === ctx.userId || memory.ownerUserId === ctx.userId) return 'owner';
      // c.roles: inside the transaction these are the transaction context's reloaded platform roles, never the request's.
      if (await managesApp({ db: c.db, userId: ctx.userId, roles: c.roles }, currentApp)) return 'owner';
      if (memory.organizationId && (ORG_ADMIN_DETACH_CLASSES as readonly string[]).includes(memory.class)) {
        const admin = await c.db.orgMember.findFirst({
          where: { organizationId: memory.organizationId, userId: ctx.userId!, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] } },
          select: { userId: true },
        });
        if (admin) return 'owner';
      }
      const own = await c.db.appMemoryLink.findUnique({
        where: { appId_memoryId_attachedBy: { appId, memoryId, attachedBy: ctx.userId! } }, select: { appId: true },
      });
      return own ? 'attacher' : null;
    };
    const denyOrHide = async (c: Context) => {
      if (await holdsContentReadIndependently(withoutRequestCaches(c, c.db), memoryId)) throw authorizationDenied();
      throw notFound();
    };
    if (!(await authority(ctx))) return denyOrHide(ctx);
    return withAuthorizedTx(
      ctx,
      [
        { kind: 'app', id: app.id },
        ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
        ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
        { kind: 'memory', id: memoryId },
        ...(first.organizationId ? [{ kind: 'org' as const, id: first.organizationId }] : []),
        ...(first.ownerUserId ? [{ kind: 'user' as const, id: first.ownerUserId }] : []),
        ...(first.userId ? [{ kind: 'user' as const, id: first.userId }] : []),
      ],
      async (txCtx) => {
        if (!(await authority(txCtx))) await denyOrHide(txCtx);
      },
      async (tx, txCtx) => {
        const kind = await authority(txCtx);
        // Fails closed: no authority here removes nothing, and only an owner or manager removes every link of the memory.
        if (kind === null) throw authorizationDenied();
        await tx.appMemoryLink.deleteMany({
          where: { appId, memoryId, ...(kind === 'attacher' ? { attachedBy: ctx.userId! } : {}) },
        });
        return true;
      },
    );
  },
};

/** Classes the attachable-memory picker never offers: `system` (refused by attach) and `app` (R3, Decided; cor:dmo:060:22). */
const UNATTACHABLE_CLASSES = ['system', 'app'] as const;

/**
 * #5393 (hrn:node:hadronmemory.com:specs:cor:dmo:060:22; envelope hrn:node:hadronmemory.com:specs:cor:api:120:02): the
 * attachable-memory picker's search door, `attachableMemories(appRef, query, limit, offset)`. One page of the memories the
 * caller could attach to the App with `attachMemoryToApp`.
 *
 * Judged in `attachMemoryToApp`'s own order with its own predicates, so the door has no gate of its own to drift:
 *   person only (UNAUTHENTICATED / one FORBIDDEN for an App key, worker session, impersonation or run; these read nothing)
 *   -> one FAN_OUT_READS admission (the #1793 findNodes pattern; a refused call reads nothing) -> `resolveAttachApp`
 *   (unknown, deleted, or neither a member nor the owner of a user-owned App: one FORBIDDEN; uninstalled: APP_UNINSTALLED).
 * Candidates are `memoryIdsHeldIndependently`, the enumeration `holdsContentReadIndependently` judges one row of, minus deleted
 * rows, classes `system` and `app`, and every memory with ANY link row for this App (any attacher, active or inactive: a
 * surface never offers a memory as attachable while its attachment exists). `query` is a case-insensitive contains over the
 * name or the URN (a leading `hrn:mem:` is ignored for the URN, which is stored without it); blank means no text filter.
 * Ordered by name then id; limit default 20, cap 200, 0 = count only.
 */
export async function attachableMemoriesPage(
  ctx: Context,
  { appRef, query, limit, offset }: { appRef: string; query?: string | null; limit?: number | null; offset?: number | null },
) {
  // The principal checks read nothing, so they precede the admission (findNodes' order: side-effect-free checks first).
  if (!ctx.userId) {
    throw new GraphQLError('Listing attachable memories requires a signed-in user.', { extensions: { code: 'UNAUTHENTICATED' } });
  }
  if (ctx.appKeyId || ctx.sessionId || ctx.sessionBindingRefused || ctx.impersonation || isRunPrincipal(ctx)) {
    throw authorizationDenied();
  }
  await admitOperationRate(ctx, ctx.db, 'FAN_OUT_READS', ctx.limiterIdentity ?? transportRateIdentity(ctx));
  const app = await resolveAttachApp(ctx, appRef);
  const take = clampListTake(limit);
  const skip = Math.max(0, offset ?? 0);
  const ids = await memoryIdsHeldIndependently(ctx);
  // Prisma's `contains` puts the value between `%` unescaped, so the LIKE metacharacters are escaped here: the query is
  // matched literally, never as a pattern.
  const literal = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);
  const raw = query?.trim() ?? '';
  const needle = literal(raw);
  const urnNeedle = literal(raw.replace(/^hrn:mem:/i, ''));
  const where: Prisma.MemoryWhereInput = {
    id: { in: ids },
    deletedAt: null,
    class: { notIn: [...UNATTACHABLE_CLASSES] },
    appLinks: { none: { appId: app.id } },
    ...(raw
      ? { OR: [{ name: { contains: needle, mode: 'insensitive' } }, { urn: { contains: urnNeedle, mode: 'insensitive' } }] }
      : {}),
  };
  const [total, items] = await Promise.all([
    ctx.db.memory.count({ where }),
    take === 0
      ? Promise.resolve([])
      : ctx.db.memory.findMany({ where, include: MEMORY_INCLUDE, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip, take }),
  ]);
  return { items, total };
}

/**
 * The attach target: unknown or deleted App, or a caller who is neither a member nor the owner of a user-owned App, are ONE
 * refusal; an uninstalled App then answers APP_UNINSTALLED.
 */
async function resolveAttachApp(ctx: Context, appRef: string) {
  let appId: string;
  try { ({ id: appId } = await resolveAppRef(ctx.db, appRef)); }
  catch (error) {
    if (isAppRefResolutionFailure(error)) throw authorizationDenied();
    throw error;
  }
  const app = await ctx.db.app.findUniqueOrThrow({
    where: { id: appId }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
  });
  if (app.deletedAt) throw authorizationDenied();
  await requireAttachAccess(ctx, app);
  if (app.uninstalledAt) {
    throw new GraphQLError('This App has been uninstalled and cannot be written to.', { extensions: { code: 'APP_UNINSTALLED' } });
  }
  return app;
}

/**
 * Who may attach to the App, for every admitted class: a live App member, or (#5584, cor:dmo:060:22 "To which App"; Holger
 * 2026-11-30) the signed-in owner of a USER-OWNED App with no membership row, the same set `createMemoryInApp` admits
 * (`isUserOwnerOfApp`, cor:dmo:060:20). An organization's App admits members only. No platform-admin bypass. The picker
 * door reaches this through `resolveAttachApp`, so both doors keep one admit set.
 */
async function requireAttachAccess(
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<void> {
  if (isUserOwnerOfApp(app, ctx.userId!)) return;
  const member = await ctx.db.appMember.findUnique({
    where: { appId_userId: { appId: app.id, userId: ctx.userId! } }, select: { appId: true },
  });
  if (!member) throw authorizationDenied();
}
