import { assetLimitCaller } from '../../../lib/asset/ownerBytes.js';
import { GraphQLError } from 'graphql';
import { ownerHeadroomRefusals, requireOwnerHeadroomMany } from '../../../../auth/lib/ownerLimits/gate.js';
import { memoryCountsAgainstOwner } from '../../../../auth/lib/ownerLimits/keys.js';
import { Prisma, type Memory } from '../../../../../generated/prisma/index.js';
import { resolveMemoryRef } from '../../../lib/entityRef/memoryRef.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { mintLocalSlug } from '../../../lib/mintLocalSlug.js';
import { recordUrnRename } from '../../../lib/urnAlias.js';
import { requireOrgAction } from '../../../../auth/lib/auth/orgAction.js';
import { withoutPlatformRole } from '../../../../auth/lib/auth/platformRole.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import {
  type Context,
  concealUnreadableDenial,
  isPlatformAdmin,
  requireOrgRole,
  requireCallerIdentity,
} from './resolvers.helpers.js';
import { forbiddenError } from '../../../../../shared/lib/refusals.js';
import { ownedBy, ownerRefOf, type OwnerRef } from '../../../../auth/lib/owner.js';
import { countsForOwnerOf } from '../../../../auth/lib/ownerLimits/countsFor.js';
import { isUserHolding, userHoldingCreatorMayRead } from '../../../lib/auth/userHolding.js';
import { heldSpecRefusal } from '../../../lib/specPlacement.js';

type TransferClass = 'knowledge' | 'group' | 'personal' | 'private';
type TransferDb = Prisma.TransactionClient;
type Destination = {
  kind: 'organization' | 'user';
  id: string;
  root: string;
};
type TransferInput = {
  memoryRef: string;
  orgRef?: string | null;
  userRef?: string | null;
  targetClass?: TransferClass | null;
  expectedNewUrn?: string | null;
  resetGroupMembers?: boolean | null;
  dryRun?: boolean | null;
};
type Dependent = { kind: string; count: number; handling: 'CARRY' | 'REFUSE' | 'REMOVE' | 'CREATE' };
type Blocker = { code: string; message: string };

function refusal(code: string, message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code } });
}

/** The source gate runs before any dependency or destination detail is returned. */
async function authorizeSource(ctx: Context, memory: Memory, ref: string): Promise<void> {
  await concealUnreadableDenial(ctx, memory.id, ref, async () => {
    if (!ctx.userId || ctx.impersonation) throw forbiddenError();
    // hadron-internal#89 (cor:cht:010:02): a per-user chat holding (the chat of the user it serves, recorded as its creator) is moved by that user alone, acting as themselves. Today even the creator's real move is refused by the dependents check (the Agent scope), so this gate is what keeps the PREVIEW and any future move from a role. A platform or organisation role
    // that could carry it into its own namespace would read it back (cor:cht:010:02, user only).
    if (isUserHolding(memory) && !userHoldingCreatorMayRead(ctx, memory)) throw forbiddenError();
    // personal/private's strict owner is separate from the tenant owner. An
    // org ADMIN cannot read, edit, or transfer someone else's private content.
    if (memory.userId !== null) {
      if (memory.userId !== ctx.userId) throw forbiddenError();
      return;
    }
    if (isPlatformAdmin(ctx)) return;
    if (memory.ownerUserId !== null) {
      if (memory.ownerUserId !== ctx.userId) throw forbiddenError();
      return;
    }
    if (memory.organizationId !== null) {
      await requireOrgAction(ctx, memory.organizationId, 'memory.delete');
      return;
    }
    throw forbiddenError();
  });
}

/** Resolve a target only after source authorization, preserving the strict-owner transfer boundary. */
async function resolveDestination(ctx: Context, input: TransferInput, source: Memory): Promise<Destination> {
  if ((input.orgRef == null) === (input.userRef == null)) {
    throw refusal('BAD_USER_INPUT', 'Provide exactly one of orgRef or userRef.');
  }
  // cor:acl:010:02: strict-owned content may leave the owner's namespace
  // only for an organization they administer, with an explicit class change.
  // Check before resolving userRef so a target user's existence is not exposed.
  if (source.userId !== null && input.userRef != null) {
    throw refusal('MEMORY_TRANSFER_USER_TARGET_UNSUPPORTED',
      'A personal or private memory can be transferred only to an organization the owner administers.');
  }
  if (input.orgRef != null) {
    const { id } = await resolveOrgRef(ctx.db, input.orgRef);
    await requireOrgRole(ctx, id, 'ADMIN');
    const org = await ctx.db.organization.findUniqueOrThrow({ where: { id }, select: { urn: true } });
    const destination: Destination = { kind: 'organization', id, root: org.urn };
    await refuseSelfAdmission(ctx, input, source, destination);
    return destination;
  }
  const { id } = await resolveUserRef(ctx.db, input.userRef!);
  if (!isPlatformAdmin(ctx) && (ctx.impersonation || ctx.userId !== id)) {
    throw refusal('FORBIDDEN', 'You may transfer a memory only into your own user namespace.');
  }
  const user = await ctx.db.user.findUniqueOrThrow({ where: { id }, select: { handle: true } });
  if (!user.handle) throw refusal('TARGET_HANDLE_REQUIRED', 'The receiving user needs a handle before transfer.');
  const destination: Destination = { kind: 'user', id, root: user.handle };
  await refuseSelfAdmission(ctx, input, source, destination);
  return destination;
}

/**
 * #7046 (cor:acl:010:01, QLY = A): an admin never lets themselves in. When the platform role is the caller's ONLY claim to move
 * this memory, a move that would give the caller access they did not have is refused: to themselves, to an organization they are a
 * current member of (any role), or as a group memory (the caller becomes its first owner), including a group memory moved with no
 * `targetClass`, which stays one. "Only claim" is judged on the memory being moved: without the platform role, could the caller move it out?
 * Its owner, or an ADMIN of the owning organization, is judged as today wherever it goes. Thrown with `dryRun` too, before the plan,
 * like the other refusals about who may move a memory; the caller has passed the source gate, so the message gives nothing away.
 */
async function refuseSelfAdmission(ctx: Context, input: TransferInput, source: Memory, destination: Destination): Promise<void> {
  // The platform-role return is defence in depth: a caller without the platform role already passed the source gate on a claim of their
  // own. The strict-owner return is NOT redundant: a personal or private memory anchored in an organization has no `ownerUserId`, so
  // without it the organization branch below would judge its own owner (#7046 seats; pinned).
  if (!isPlatformAdmin(ctx) || !ctx.userId) return;
  if (source.userId !== null) return; // strict owner: the source gate already admitted only the owner, in their own right
  if (source.ownerUserId !== null) {
    if (source.ownerUserId === ctx.userId) return;
  } else if (source.organizationId !== null) {
    try {
      // The same source gate, with the platform role taken away.
      await requireOrgAction(withoutPlatformRole(ctx), source.organizationId, 'memory.delete');
      return;
    } catch (error) {
      if (!isAuthorizationDenial(error)) throw error;
    }
  }
  const staysOrBecomesGroup = targetClassOf(source, input.targetClass) === 'group';
  const toSelf = destination.kind === 'user' && destination.id === ctx.userId;
  const toOwnOrg = destination.kind === 'organization' && !!(await ctx.db.orgMember.findFirst({
    where: { organizationId: destination.id, userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP }, select: { userId: true },
  }));
  if (toSelf || toOwnOrg || staysOrBecomesGroup) {
    throw refusal('FORBIDDEN', "A platform admin can't move a memory to themselves, to an organization they belong to, or as a group memory: that would give the admin access they did not have.");
  }
}

/** Serialize destination root renames before locking the source Memory. */
async function lockDestinationRoot(tx: TransferDb, destination: Destination): Promise<void> {
  // Both rename paths lock their owner row first, then cascade into Memory
  // rows. Follow that order so a rename cannot finish between root lookup
  // and the transfer's ownership/URN update.
  const rows = destination.kind === 'user'
    ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${destination.id} FOR UPDATE`
    : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE id = ${destination.id} FOR UPDATE`;
  if (rows.length === 0) {
    throw refusal('STALE_TRANSFER_PREVIEW', 'The destination changed since the preview; run a new dryRun.');
  }
}

function targetClassOf(memory: Memory, requested: TransferClass | null | undefined): TransferClass {
  const current = memory.class as TransferClass;
  return requested ?? current;
}

/**
 * #5506 (cor:acl:150:02): the owner the moving memory's nodes and files will COUNT FOR once it is stored under `destination` with
 * `targetClass`, through the one counts-for rule (`countsFor.ts`). The receiving side is judged with this owner, and the owner-limit counts
 * read the counts-for figure on both sides (the source's drops by what moves). A memory under an Agent is refused by the preview (Agent
 * scope), so today this is always the destination itself; reading it through the rule keeps a future change to that refusal from charging
 * the wrong owner.
 */
function receivingCountsForOwner(memory: Memory, destination: Destination, targetClass: TransferClass): OwnerRef {
  const owner = countsForOwnerOf({
    organizationId: destination.kind === 'organization' ? destination.id : null,
    ownerUserId: destination.kind === 'user' ? destination.id : null,
    // Only a USER destination can hold a personal or private memory (an organization destination with that class is a blocker, but a
    // dryRun still reads the limit), so an organization id is never modelled as the memory's user.
    userId: destination.kind === 'user' && (targetClass === 'personal' || targetClass === 'private') ? destination.id : null,
    userMemoryOfAgentId: memory.userMemoryOfAgentId,
  });
  if (!owner) throw new Error('receivingCountsForOwner: a destination always names an owner');
  return owner;
}

/** What the receiving owner takes on: the memory itself when its target class counts, and its live nodes. */
async function transferLimitChecks(tx: TransferDb, memory: Memory, targetClass: TransferClass) {
  const live = BigInt(await tx.node.count({ where: { memoryId: memory.id, deletedAt: null } }));
  const [{ n: bytes }] = await tx.$queryRaw<Array<{ n: bigint }>>`
    SELECT COALESCE(sum(size_bytes), 0)::bigint AS n FROM assets
    WHERE memory_id = ${memory.id} AND deleted_at IS NULL AND scan_status <> 'BLOCKED'`;
  return [
    { key: 'memories' as const, amount: memoryCountsAgainstOwner({ class: targetClass, appId: memory.appId, isInstallMemory: memory.isInstallMemory }) ? 1n : 0n },
    { key: 'nodes' as const, amount: live },
    { key: 'assetBytes' as const, amount: bytes },
  ];
}

function isSameOwner(memory: Memory, destination: Destination): boolean {
  return (destination.kind === 'organization' && memory.organizationId === destination.id) ||
    (destination.kind === 'user' && memory.ownerUserId === destination.id);
}

async function transferPreview(
  tx: TransferDb,
  memory: Memory,
  destination: Destination,
  requestedClass: TransferClass | null | undefined,
  resetGroupMembers: boolean | null | undefined,
  actorUserId: string | undefined,
  limits?: { caller: { userId: string } | null },
) {
  const oldRoot = memory.urn.slice(0, memory.urn.indexOf(':'));
  const desiredSlug = memory.urn.slice(memory.urn.lastIndexOf(':') + 1);
  const { urn: newUrn } = await mintLocalSlug({
    root: destination.root,
    desiredSlug,
    authorRoot: oldRoot,
    // A tombstone or legacy alias still occupies a published name. Do not
    // reclaim it as part of a transfer; mint a distinct slug instead.
    isTaken: async (urn) => (await tx.memory.count({
      where: { OR: [{ urn }, { legacyUrn: urn }] },
    })) > 0 || (await tx.urnAlias.count({ where: { urn, entityType: 'MEMORY' } })) > 0,
  });
  const targetClass = targetClassOf(memory, requestedClass);
  const blockers: Blocker[] = [];
  const dependents: Dependent[] = [];
  const add = (kind: string, count: number, handling: Dependent['handling']) => {
    dependents.push({ kind, count, handling });
    if (count > 0 && handling === 'REFUSE') {
      blockers.push({
        code: 'MEMORY_TRANSFER_DEPENDENTS',
        message: kind === 'Memory members' && memory.class === 'group'
          ? `Pass resetGroupMembers: true to revoke all ${count} group member(s) as part of the transfer.`
          : `Remove or detach ${kind} (${count}) before transfer.`,
      });
    }
  };
  const id = memory.id;
  add('App scope', memory.appId === null ? 0 : 1, 'REFUSE');
  add('Agent scope', Number(memory.userMemoryOfAgentId !== null) + Number(memory.sharedMemoryOfAgentId !== null), 'REFUSE');
  add('Agent system-memory link', await tx.agent.count({ where: { systemMemoryId: id, deletedAt: null } }), 'REFUSE');
  add('Worker link', await tx.worker.count({ where: { memoryId: id } }), 'REFUSE');
  add('Memory members', await tx.memoryMember.count({ where: { memoryId: id } }),
    memory.class === 'group' && resetGroupMembers === true ? 'REMOVE' : 'REFUSE');
  add('Memory shares', await tx.memoryShare.count({ where: { memoryId: id } }), 'REFUSE');
  add('Agent grants', await tx.agentMemoryItem.count({ where: { memoryId: id, deletedAt: null } }), 'REFUSE');
  add('Scope grants', await tx.scopeMemory.count({ where: { memoryId: id } }), 'REFUSE');
  add('Subscriptions', await tx.memorySubscription.count({ where: { memoryId: id, deletedAt: null } }), 'REFUSE');
  add('Licenses', await tx.memoryLicense.count({ where: { memoryId: id, deletedAt: null } }), 'REFUSE');
  add('Channels', await tx.channel.count({ where: { memoryId: id, deletedAt: null } }), 'REFUSE');
  add('Marketplace listing', Number(memory.listedOnMarketplace), 'REFUSE');
  add('Active sessions', await tx.session.count({ where: { memoryId: id, endedAt: null } }), 'REFUSE');
  // Trigger records retain the entry node's URN rather than a Memory FK. A
  // transfer changes their authorization scope, so the owner must detach them.
  const oldAliases = await tx.urnAlias.findMany({
    where: { entityType: 'MEMORY', entityId: id }, select: { urn: true },
  });
  const entryUrns = [...new Set([memory.urn, memory.legacyUrn, ...oldAliases.map((a) => a.urn)]
    .filter((urn): urn is string => !!urn))];
  const entryPrefixes = entryUrns.flatMap((urn) => [
    `${urn}:`, `hrn:node:${urn}:`, `${urn.replace(':', '::')}::`,
    `hrn:node:${urn.replace(':', '::')}::`,
  ]);
  const entryRef = { OR: entryPrefixes.map((prefix) => ({ entryNodeUrn: { startsWith: prefix } })) };
  // Only the source tenant's triggers are dependents the source owner can
  // manage. Counting foreign tenants' refs would leak their trigger inventory
  // and let one of them block a transfer indefinitely. Historical node URNs
  // continue to resolve through aliases; ordinary run authorization applies.
  const sourceOrgId = memory.organizationId;
  add('Schedules', sourceOrgId ? await tx.agentSchedule.count({ where: { ...entryRef, organizationId: sourceOrgId, deletedAt: null } }) : 0, 'REFUSE');
  add('Webhooks', sourceOrgId ? await tx.agentWebhook.count({ where: { ...entryRef, organizationId: sourceOrgId, deletedAt: null } }) : 0, 'REFUSE');
  add('Active web-fetch polls', sourceOrgId ? await tx.webFetchPollBinding.count({ where: { ...entryRef, organizationId: sourceOrgId, cancelledAt: null } }) : 0, 'REFUSE');
  add('MCP selections (reauthorized on read)', await tx.mcpSessionState.count({ where: { memoryId: id } }), 'CARRY');
  add('Git mirror binding', Number(memory.source !== null || memory.sourceTokenEncrypted !== null || memory.sourceTokenExpiresAt !== null || memory.readBranch !== null || memory.writeBranch !== null), 'REFUSE');
  add('Node mirror provenance', await tx.node.count({ where: { memoryId: id, ownerRepo: { not: null } } }), 'REFUSE');
  add('Nodes', await tx.node.count({ where: { memoryId: id } }), 'CARRY');
  add('Node embeddings', await tx.nodeEmbedding.count({ where: { memoryId: id } }), 'CARRY');
  add('Node revisions', await tx.nodeRevision.count({ where: { memoryId: id } }), 'CARRY');
  add('Node validation reports', await tx.nodeContentValidationReport.count({ where: { memoryId: id } }), 'CARRY');
  add('Edges', await tx.edge.count({ where: { memoryId: id } }), 'CARRY');
  add('Assets', await tx.asset.count({ where: { memoryId: id } }), 'CARRY');
  add('Memory configuration', await tx.memoryConfig.count({ where: { memoryId: id } }), 'CARRY');
  add('Log history', await tx.memoryLogEntry.count({ where: { memoryId: id } }), 'CARRY');
  add('Usage history', await tx.usageEvent.count({ where: { memoryId: id } }), 'CARRY');
  // #5607: reads older than 90 days are folded into daily per-node counts, keyed by the same memory id.
  add('Folded read counts', await tx.usageNodeReadDay.count({ where: { memoryId: id } }), 'CARRY');
  add('Server log history', await tx.serverLogEntry.count({ where: { memoryId: id } }), 'CARRY');
  add('App log history', await tx.appLogEntry.count({ where: { memoryId: id } }), 'CARRY');
  // #5077: a person's memory counts its owner's active runs too (a run of a person's App), by both owner columns.
  const sourceOwner = ownerRefOf(memory);
  add('Active runs', sourceOwner ? await tx.appRun.count({ where: {
    ...ownedBy(sourceOwner),
    status: { in: ['PENDING', 'RUNNING'] },
    OR: [...entryRef.OR, ...entryPrefixes.map((prefix) => ({ curNodeUrn: { startsWith: prefix } }))],
  } }) : 0, 'REFUSE');

  if (memory.class === 'system' || memory.class === 'app') {
    blockers.unshift({ code: 'UNSUPPORTED_MEMORY_CLASS', message: `class='${memory.class}' cannot be transferred independently.` });
  }
  if (destination.kind === 'user' && targetClass !== 'personal' && targetClass !== 'private') {
    blockers.unshift({ code: 'MEMORY_TRANSFER_CLASS_REQUIRED', message: 'A user destination requires an explicit personal or private targetClass.' });
  }
  if (destination.kind === 'organization' && targetClass !== 'knowledge' && targetClass !== 'group') {
    blockers.unshift({ code: 'MEMORY_TRANSFER_CLASS_REQUIRED', message: 'An organization destination requires an explicit knowledge or group targetClass.' });
  }
  if (targetClass === 'group' && destination.kind === 'organization') {
    // The receiving administrator becomes the first group owner on apply.
    add('Receiving group owner', 1, 'CREATE');
    if (!actorUserId) {
      blockers.unshift({ code: 'MEMORY_TRANSFER_GROUP_OWNER_REQUIRED', message: 'A receiving user is required as the first group owner.' });
    }
  }
  if (resetGroupMembers === true && memory.class !== 'group') {
    blockers.unshift({ code: 'MEMORY_TRANSFER_MEMBER_RESET_INVALID', message: 'resetGroupMembers applies only to a group-class source.' });
  }
  if (memory.isEncrypted) {
    blockers.unshift({ code: 'ENCRYPTED_MEMORY_TRANSFER_UNSUPPORTED', message: 'Encrypted memories cannot be transferred until data-key custody is supported.' });
  }
  if (memory.requiresLicense) {
    blockers.push({ code: 'MEMORY_TRANSFER_DEPENDENTS', message: 'Disable the license requirement before transfer.' });
  }
  if (isSameOwner(memory, destination)) {
    blockers.unshift({ code: 'MEMORY_TRANSFER_SAME_OWNER', message: 'The memory already belongs to that owner.' });
  }
  // #6248 — a transfer is the door that changes a memory's class: one that holds a live spec does not become a personal or
  // private memory. Apply asks again here under the memory row's FOR UPDATE, so it sees a spec a writer committed before.
  const heldSpec = await heldSpecRefusal(tx, id, { class: targetClass, isInstallMemory: memory.isInstallMemory, appId: memory.appId });
  if (heldSpec) blockers.push(heldSpec);
  // #5016 (ruling 4): a `dryRun` shows an owner limit as one more blocker, in the caller's own form. The apply path judges it under
  // the lock instead (`transferLimitChecks`), so this read is advisory.
  if (limits && !blockers.some((b) => b.code === 'MEMORY_TRANSFER_SAME_OWNER')) {
    const refusals = await ownerHeadroomRefusals(tx as Prisma.TransactionClient, {
      owner: receivingCountsForOwner(memory, destination, targetClass),
      checks: await transferLimitChecks(tx, memory, targetClass), caller: limits.caller,
    });
    for (const r of refusals) blockers.push({ code: 'OWNER_LIMIT_REACHED', message: r.message });
  }
  return {
    memoryId: id, oldUrn: memory.urn, newUrn,
    fromOwner: memory.organizationId ?? memory.ownerUserId!,
    toOwner: destination.id,
    currentClass: memory.class,
    targetClass,
    dependents, blockers, canApply: blockers.length === 0, applied: false,
  };
}

export const memoryTransferMutations = {
  transferMemoryOwnership: async (_: unknown, input: TransferInput, ctx: Context) => {
    requireCallerIdentity(ctx);
    const { id } = await resolveMemoryRef(ctx.db, input.memoryRef);
    const memory = await ctx.db.memory.findUniqueOrThrow({ where: { id } });
    await authorizeSource(ctx, memory, input.memoryRef);
    const destination = await resolveDestination(ctx, input, memory);
    if (input.dryRun === true) return transferPreview(ctx.db as TransferDb, memory, destination, input.targetClass, input.resetGroupMembers, ctx.userId, { caller: assetLimitCaller({ userId: ctx.userId, impersonation: ctx.impersonation }) });

    // #6557: a same-owner apply is refused before `withAuthorizedTx` takes any row lock. The anchors take the organization and memory
    // `FOR SHARE` and `lockDestinationRoot` then upgrades the destination organization to `FOR UPDATE`, which closes a lock cycle
    // with a slug rename (organization SHARE, then memory UPDATE). The refusal stays after `authorizeSource` and `resolveDestination`
    // so a caller refused there learns nothing new; the in-transaction blocker below still judges a racing change.
    if (isSameOwner(memory, destination)) {
      throw refusal('MEMORY_TRANSFER_SAME_OWNER', 'The memory already belongs to that owner.');
    }

    try {
      let current: Memory;
      let currentDestination: Destination;
      return await withAuthorizedTx(
        ctx,
        [
          { kind: 'memory', id },
          ...(memory.organizationId ? [{ kind: 'org' as const, id: memory.organizationId }] : []),
          ...(memory.ownerUserId ? [{ kind: 'user' as const, id: memory.ownerUserId }] : []),
          ...(memory.userId ? [{ kind: 'user' as const, id: memory.userId }] : []),
          destination.kind === 'organization'
            ? { kind: 'org', id: destination.id }
            : { kind: 'user', id: destination.id },
        ],
        async (txCtx) => {
          if (current.organizationId !== memory.organizationId ||
              current.ownerUserId !== memory.ownerUserId || current.userId !== memory.userId) {
            throw refusal('STALE_TRANSFER_PREVIEW', 'Memory ownership changed since the preview; run a new dryRun.');
          }
          await authorizeSource(txCtx, current, input.memoryRef);
          currentDestination = await resolveDestination(txCtx, input, current);
          if (currentDestination.kind !== destination.kind || currentDestination.id !== destination.id) {
            throw refusal('STALE_TRANSFER_PREVIEW', 'The destination changed since the preview; run a new dryRun.');
          }
        },
        async (tx) => {
        const plan = await transferPreview(tx, current, currentDestination, input.targetClass, input.resetGroupMembers, ctx.userId);
        if (plan.blockers.length > 0) throw refusal(plan.blockers[0].code, plan.blockers[0].message);
        if (input.expectedNewUrn != null && input.expectedNewUrn !== plan.newUrn) {
          throw refusal('STALE_TRANSFER_PREVIEW', 'The target URN changed since the preview; run a new dryRun.');
        }
        // #5016 and #5017: the receiving owner takes the memory, its live nodes and its live files' bytes with it; ONE multi-key call, so the
        // owner-limit locks are taken together in resolved order. The owner differs here (a same-owner transfer is a blocker above); before any
        // change, so a refusal leaves the source unchanged. The caller is the asset door's own (no number for impersonation or a headless run).
        await requireOwnerHeadroomMany(tx, {
          owner: receivingCountsForOwner(current, currentDestination, plan.targetClass),
          checks: await transferLimitChecks(tx, current, plan.targetClass),
          caller: assetLimitCaller({ userId: ctx.userId, impersonation: ctx.impersonation }),
        });
        if (current.class === 'group' && input.resetGroupMembers === true) {
          await tx.memoryMember.deleteMany({ where: { memoryId: id } });
        }
        await tx.memory.update({
          where: { id },
          data: {
            organizationId: currentDestination.kind === 'organization' ? currentDestination.id : null,
            ownerUserId: currentDestination.kind === 'user' ? currentDestination.id : null,
            userId: plan.targetClass === 'personal' || plan.targetClass === 'private' ? currentDestination.id : null,
            class: plan.targetClass,
            visibility: plan.targetClass === 'group' ? 'GROUP' : plan.targetClass === 'knowledge'
              ? (current.class === 'knowledge' ? current.visibility : 'ORGANIZATION') : null,
            listedOnMarketplace: false,
            urn: plan.newUrn,
            legacyUrn: current.urn,
            updatedBy: ctx.userId ?? ctx.clientId ?? null,
          },
        });
        if (plan.targetClass === 'group') {
          await tx.memoryMember.create({
            data: { memoryId: id, userId: ctx.userId!, role: 'owner', createdBy: ctx.userId },
          });
        }
        await recordUrnRename(tx, {
          entityType: 'MEMORY', entityId: id,
          oldUrn: current.urn, newUrn: plan.newUrn,
          createdBy: ctx.userId ?? ctx.clientId ?? null,
        });
        if (current.legacyUrn && current.legacyUrn !== current.urn) {
          await recordUrnRename(tx, {
            entityType: 'MEMORY', entityId: id,
            oldUrn: current.legacyUrn, newUrn: plan.newUrn,
            createdBy: ctx.userId ?? ctx.clientId ?? null,
          });
        }
        await tx.memoryLogEntry.create({
          data: {
            memoryId: id, level: 'INFO', eventType: 'OTHER',
            message: `Memory transferred from ${plan.fromOwner} to ${plan.toOwner}.`,
            detail: {
              oldUrn: current.urn, newUrn: plan.newUrn,
              fromOwner: plan.fromOwner, toOwner: plan.toOwner,
            fromClass: current.class, toClass: plan.targetClass,
            removedGroupMembers: plan.dependents.find((d) => d.kind === 'Memory members' && d.handling === 'REMOVE')?.count ?? 0,
            actorId: ctx.userId ?? ctx.clientId ?? null,
            },
            createdBy: ctx.userId ?? ctx.clientId ?? null,
          },
        });
        return { ...plan, applied: true };
        },
        { lockMode: 'exclusive', timeout: 15_000, afterLock: async (tx) => {
          // Destination root locks precede the Memory row lock, matching the
          // rename cascade. Both row locks follow the authority anchors.
          await lockDestinationRoot(tx, destination);
          await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
          current = await tx.memory.findUniqueOrThrow({ where: { id } });
          if (current.deletedAt) throw refusal('MEMORY_NOT_FOUND', 'Memory not found.');
        } },
      );
    } catch (error) {
      // Two source rows can transfer toward the same free destination URN at
      // once. The unique index is the final arbiter; ask the loser to preview
      // again instead of surfacing Prisma's constraint error.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw refusal('STALE_TRANSFER_PREVIEW', 'The target URN was claimed by another transfer; run a new dryRun.');
      }
      throw error;
    }
  },
};
