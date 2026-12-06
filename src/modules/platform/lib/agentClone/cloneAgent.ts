/**
 * #2245 (S1) — `cloneAgent`: one new Agent in a target organisation, copied from a source Agent the
 * caller may clone (cor:dmo:050:18, R144-R149, R156, R169-R174, R179, R181). One transaction; any
 * failure leaves nothing behind.
 *
 * Lock order (pinned by `cloneAgentPins.test.ts`; every step releases at commit):
 *   1. authority anchors, exclusive, in one `lockAuthorityAnchors` call: target org, caller, source
 *      Agent, each import Agent, source system memory, the source's owner org/user;
 *   2. `afterAnchors`, advisory only and before ANY row lock: the source system memory's channel-host key
 *      (`lockMemoryForChannelChange`), then the base-graph lock. `setAgentBase` takes the graph lock and then
 *      the child row FOR UPDATE, so a clone holding an Agent row FOR SHARE and waiting for the graph lock
 *      would cycle with it;
 *   3. the anchor rows FOR SHARE (org, user, memory, agent), then in `afterLock` the memory rows sorted by id
 *      (system memory FOR UPDATE, each linked memory FOR SHARE), then the Agent rows (source, imports, base)
 *      FOR SHARE; the pre-read plan is re-checked against those rows;
 *   4. the live context, then the gates re-run on it; then snapshot read, write, subscribe + re-classify,
 *      validation read, audit row.
 * READ COMMITTED, so the snapshot is linearizable rather than MVCC: a fingerprint of everything copied is
 * taken before the write and again after it, and a difference rolls the clone back for a bounded retry. Each
 * fingerprint includes the rows' `xmin`, so a change that is reverted before the second read still differs
 * (a reverted update is a new tuple version); an `xmin` freeze mid-transaction can only cause a spurious retry.
 */
import { ownerLimitCaller } from '../../../auth/lib/ownerLimits/nodes.js';
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { requireOrgRole, requireReadableAgent, getAccessibleMemoryIds, type Context, AGENT_INCLUDE } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { withAuthorizedTx } from '../../../auth/api/graphql/schema/authorizedTx.js';
import { AgentUrnTakenError } from '../../api/graphql/schema/resolvers.mutation.agent.js';
import { cloneMemoryGraphInTx, reconcileStampedSourceNodes } from '../../../core/controller/operations/cloneMemory.js';
import { ensureAgentOrgGrant } from '../../controller/operations/ensureAgentOrgGrant.js';
import { subscribeOrgToPublicAgentInTx } from '../../controller/operations/subscribeOrgToPublicAgent.js';
import { clearInstallGrantReport } from '../grants/installRequests.js';
import { backfillMemoryEmbeddings } from '../../../core/services/embedding/enqueue.js';
import { writeAgentBase, lockAgentBaseGraph } from '../agentBase.js';
import { type AuthorityAnchor } from '../../../auth/lib/auth/authorityAnchors.js';
import { classifyOrgAgentLicense } from '../auth/orgAgentInstallLicense.js';
import { lockMemoryForChannelChange } from '../channels.js';
import { resolveAgentRef } from '../entityRef/agentRef.js';
import { AgentNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { resolveOrgRef } from '../../../auth/lib/entityRef/orgRef.js';
import { resolveUserRef } from '../../../auth/lib/entityRef/userRef.js';
import { generateId } from '../../../../shared/lib/id.js';
import { jsonOrDbNull } from '../../../core/lib/nodeRevisionSnapshot.js';
import { reclaimTombstonedMemory } from '../../../specs/lib/mintedSpecPermanence.js';
import { deriveSlugFromName } from '../../../../shared/lib/urn.js';
import { derivedSlugBase, isUrnUniqueViolationOf, nextFreeDerivedSlug, retryDerivedSlugRace } from '../../../core/lib/derivedSlug.js';
import { agentTakenAmong } from '../derivedSlugProbes.js';
import { CLONE_BLOCKER_CODES, CLONE_SOURCE_CHANGED, cloneBlockers } from './blockers.js';

/** Whole-transaction attempts before a changing source is refused as {@link CLONE_SOURCE_CHANGED}. */
export const CLONE_MAX_ATTEMPTS = 3;

/** Thrown inside the transaction to roll it back and start over on a fresh plan. */
class CloneRetry extends Error {}

/**
 * The one place a clone target ref is read (R179): an organisation today. A user ref is a known
 * future target, so it is refused typed rather than as "not found"; the audit table already carries
 * the nullable `target_user_id` for it.
 */
export async function resolveCloneTarget(ctx: Context, ref: string): Promise<{ orgId: string; urn: string }> {
  try {
    const { id } = await resolveOrgRef(ctx.db, ref);
    const org = await ctx.db.organization.findUniqueOrThrow({ where: { id }, select: { urn: true } });
    return { orgId: id, urn: org.urn };
  } catch (orgError) {
    try {
      await resolveUserRef(ctx.db, ref);
    } catch {
      throw orgError;
    }
    throw new GraphQLError('Cloning an Agent into a user is not supported yet; clone into an organization.', {
      extensions: { code: 'CLONE_TARGET_UNSUPPORTED' },
    });
  }
}

type Plan = {
  sourceId: string;
  sourceUrn: string;
  systemMemoryId: string;
  ownerOrgId: string | null;
  ownerUserId: string | null;
  baseId: string | null;
  importIds: string[];
  linkedMemoryIds: string[];
};

/** Read (no lock) what the anchors and locks will be taken on. */
async function readPlan(db: Context['db'], sourceId: string, ref: string): Promise<Plan> {
  const a = await db.agent.findUnique({ where: { id: sourceId } });
  if (!a || a.deletedAt || !a.systemMemoryId) throw new AgentNotFoundError(ref);
  const imports = await db.agentImport.findMany({ where: { parentAgentId: sourceId }, orderBy: { position: 'asc' }, select: { importedAgentId: true } });
  const links = await db.agentMemoryItem.findMany({ where: { agentId: sourceId, deletedAt: null, memory: { deletedAt: null } }, select: { memoryId: true } });
  return {
    sourceId,
    sourceUrn: a.urn,
    systemMemoryId: a.systemMemoryId,
    ownerOrgId: a.organizationId,
    ownerUserId: a.ownerUserId,
    baseId: a.extendsAgentId,
    importIds: imports.map((i) => i.importedAgentId),
    linkedMemoryIds: links.map((l) => l.memoryId),
  };
}

const samePlan = (a: Plan, b: Plan) =>
  a.systemMemoryId === b.systemMemoryId && a.ownerOrgId === b.ownerOrgId && a.ownerUserId === b.ownerUserId &&
  a.baseId === b.baseId && a.sourceUrn === b.sourceUrn &&
  JSON.stringify(a.importIds) === JSON.stringify(b.importIds) &&
  JSON.stringify([...a.linkedMemoryIds].sort()) === JSON.stringify([...b.linkedMemoryIds].sort());

/** Fingerprints of everything the clone copies; compared before and after the write. */
async function fingerprint(tx: Prisma.TransactionClient, plan: Plan) {
  const [row] = await tx.$queryRaw<Array<Record<string, string | null>>>`
    SELECT
      (SELECT md5(coalesce(string_agg(n.id || ':' || hadron_node_revision_state_hash(n) || ':' || n.xmin::text || ':' || n.is_placeholder::text
          || ':' || coalesce(n.content_hash, '') || ':' || coalesce(n.owner_repo, '') || ':' || coalesce(n.tokens::text, ''), ',' ORDER BY n.id), ''))
         FROM nodes n WHERE n.memory_id = ${plan.systemMemoryId} AND n.deleted_at IS NULL) AS nodes,
      (SELECT md5(coalesce(string_agg(jsonb_build_array(e.id, e.source_id, e.target_id, e.loc, e.name, e.description, e.is_runnable,
          e.condition, e.priority, e.data, e.governed_kind, e.xmin::text)::text, ',' ORDER BY e.id), ''))
         FROM edges e WHERE e.memory_id = ${plan.systemMemoryId} AND e.deleted_at IS NULL) AS edges,
      (SELECT md5(coalesce(string_agg(jsonb_build_array(p.id, p.source_id, p.target_id, p.loc, p.name, p.description, p.data, p.xmin::text)::text, ',' ORDER BY p.id), ''))
         FROM pending_edges p JOIN nodes n ON n.id = p.source_id
         WHERE n.memory_id = ${plan.systemMemoryId} AND p.deleted_at IS NULL) AS pending,
      (SELECT md5(jsonb_build_array(a.name, a.description, a.type, a.surfaces, a.uses_tasks, a.register_defaults,
          a.installation_policy, a.memory_provisioning, a.persona_role, a.tasks_index_ref, a.processes_index_ref, a.extends_agent_id,
          a.system_memory_id, a.visibility, a.deleted_at, a.urn, a.xmin::text)::text) FROM agents a WHERE a.id = ${plan.sourceId}) AS agent,
      (SELECT md5(coalesce(string_agg(jsonb_build_array(i.imported_agent_id, i.position, i.required, i.xmin::text)::text, ',' ORDER BY i.position), ''))
         FROM agent_imports i WHERE i.parent_agent_id = ${plan.sourceId}) AS imports,
      (SELECT md5(coalesce(string_agg(jsonb_build_array(l.memory_id, l.role, l.xmin::text)::text, ',' ORDER BY l.memory_id), ''))
         FROM agent_memory_items l JOIN memories m ON m.id = l.memory_id
         WHERE l.agent_id = ${plan.sourceId} AND l.deleted_at IS NULL AND m.deleted_at IS NULL) AS links,
      -- Membership, read in THIS statement so it shares the hashes' snapshot (see the module doc).
      (SELECT coalesce(string_agg(n.id, ',' ORDER BY n.id), '') FROM nodes n WHERE n.memory_id = ${plan.systemMemoryId} AND n.deleted_at IS NULL) AS node_ids,
      (SELECT coalesce(string_agg(e.id, ',' ORDER BY e.id), '') FROM edges e JOIN nodes n ON n.id = e.source_id
         WHERE n.memory_id = ${plan.systemMemoryId} AND e.deleted_at IS NULL) AS edge_ids,
      (SELECT coalesce(string_agg(p.id, ',' ORDER BY p.id), '') FROM pending_edges p JOIN nodes n ON n.id = p.source_id
         WHERE n.memory_id = ${plan.systemMemoryId} AND p.deleted_at IS NULL) AS pending_ids,
      (SELECT coalesce(string_agg(l.id, ',' ORDER BY l.id), '') FROM agent_memory_items l JOIN memories m ON m.id = l.memory_id
         WHERE l.agent_id = ${plan.sourceId} AND l.deleted_at IS NULL AND m.deleted_at IS NULL) AS link_ids,
      (SELECT coalesce(string_agg(i.position || ':' || i.imported_agent_id, ',' ORDER BY i.position), '')
         FROM agent_imports i WHERE i.parent_agent_id = ${plan.sourceId}) AS import_keys`;
  return row;
}

/** The first blocker as the typed error S1 throws; a retired source is "not found" (R170.4). */
function blockerError(blockers: Awaited<ReturnType<typeof cloneBlockers>>, ref: string): Error {
  const [first] = blockers;
  if (first.code === CLONE_BLOCKER_CODES.AGENT_RETIRED) return new AgentNotFoundError(ref);
  return new GraphQLError(
    first.code === CLONE_BLOCKER_CODES.AGENT_NOT_PUBLIC
      ? 'Only a PUBLIC Agent, or one you manage in the same organization, can be cloned.'
      : 'This Agent cannot be cloned.',
    { extensions: { code: first.code, blockers: blockers.map((b) => ({ code: b.code, count: b.count, subjects: b.subjects })) } },
  );
}

export type CloneAgentInput = { source: string; target: string; name?: string | null; slug?: string | null };

/** Test seams, awaited inside the transaction after the baseline read and between the copy and the validation read; production passes none. */
export type CloneAgentHooks = { afterBaseline?: (attempt: number) => Promise<void>; afterCopy?: (attempt: number) => Promise<void> };

/** The mutation body; see the module doc. Returns the new Agent (a PERSONAL draft, R146). */
export async function cloneAgent(ctx: Context, input: CloneAgentInput, hooks: CloneAgentHooks = {}) {
  const target = await resolveCloneTarget(ctx, input.target);
  // R144: the org gate runs BEFORE the source is resolved, so a non-admin learns nothing about the source.
  await requireOrgRole(ctx, target.orgId, 'ADMIN');
  const { id: sourceId } = await resolveAgentRef(ctx.db, input.source);
  const sourceRow = await ctx.db.agent.findUnique({ where: { id: sourceId } });
  await requireReadableAgent(ctx, sourceRow, input.source);

  // #5300 item 1: a clone under a DERIVED slug that loses the race for it (a create committed the URN between the probe
  // and the insert) runs again in a FRESH transaction, which re-reads the plan and re-probes under the org lock: the
  // P2002 aborted the old one, so a retry inside it would only fail with 25P02. A supplied slug is never retried.
  const derived = !(input.slug ?? '').trim();
  return retryDerivedSlugRace(derived, (e) => isUrnUniqueViolationOf(e, ['Agent', 'Memory']), () => cloneAttempts(ctx, input, hooks, target, sourceId, derived));
}

/** The source-change retry loop of {@link cloneAgent}: up to CLONE_MAX_ATTEMPTS transactions while the source moves. */
async function cloneAttempts(
  ctx: Context,
  input: CloneAgentInput,
  hooks: CloneAgentHooks,
  target: Awaited<ReturnType<typeof resolveCloneTarget>>,
  sourceId: string,
  derived: boolean,
) {
  for (let attempt = 0; attempt < CLONE_MAX_ATTEMPTS; attempt++) {
    clearInstallGrantReport(ctx.installGrantReportCollector);
    const plan = await readPlan(ctx.db, sourceId, input.source);
    const anchors: AuthorityAnchor[] = [
      { kind: 'org', id: target.orgId },
      { kind: 'agent', id: plan.sourceId },
      ...plan.importIds.map((id) => ({ kind: 'agent' as const, id })),
      { kind: 'memory', id: plan.systemMemoryId },
      ...(plan.ownerOrgId ? [{ kind: 'org' as const, id: plan.ownerOrgId }] : []),
      ...(plan.ownerUserId ? [{ kind: 'user' as const, id: plan.ownerUserId }] : []),
    ];
    try {
      const created = await withAuthorizedTx(
        ctx,
        anchors,
        (txCtx) => authorizeClone(txCtx, target.orgId, input.source, plan),
        (tx, txCtx) => writeClone(ctx, txCtx, tx, target, plan, input, { afterBaseline: () => hooks.afterBaseline?.(attempt), afterCopy: () => hooks.afterCopy?.(attempt) }),
        {
          lockMode: 'exclusive',
          timeout: 120_000,
          // Advisory keys first, before ANY row lock (Andi/Dara P2 on #2245): setAgentBase takes the graph lock and
          // then the child row FOR UPDATE, and every channel-host key holder takes the key before a memory row.
          afterAnchors: async (tx) => {
            await lockMemoryForChannelChange(tx, plan.systemMemoryId);
            await lockAgentBaseGraph(tx);
          },
          afterLock: async (tx) => {
            const memoryLocks = [
              { id: plan.systemMemoryId, update: true },
              ...plan.linkedMemoryIds.filter((id) => id !== plan.systemMemoryId).map((id) => ({ id, update: false })),
            ].sort((a, b) => a.id.localeCompare(b.id));
            for (const m of memoryLocks) {
              if (m.update) await tx.$queryRaw`SELECT id FROM memories WHERE id = ${m.id} FOR UPDATE`;
              else await tx.$queryRaw`SELECT id FROM memories WHERE id = ${m.id} FOR SHARE`;
            }
            const agentIds = [...new Set([plan.sourceId, ...plan.importIds, ...(plan.baseId ? [plan.baseId] : [])])].sort();
            for (const id of agentIds) await tx.$queryRaw`SELECT id FROM agents WHERE id = ${id} FOR SHARE`;
            const fresh = await readPlan(tx as unknown as Context['db'], plan.sourceId, input.source);
            if (!samePlan(plan, fresh)) throw new CloneRetry();
          },
        },
      );
      // Post-commit and best-effort, like createAgent: the copied nodes are stamped for the embedding drain.
      if (created.systemMemoryId) {
        await backfillMemoryEmbeddings(ctx.db, created.systemMemoryId).catch((err) => {
          console.warn('[cloneAgent] system memory embedding backfill failed:', err);
        });
      }
      return created;
    } catch (e) {
      if (e instanceof CloneRetry) continue;
      // #5300: a derived slug's clash on the URN index goes up as it came, for cloneAgent's retry to judge.
      if (derived && isUrnUniqueViolationOf(e, ['Agent', 'Memory'])) throw e;
      throw mapUrnTaken(e);
    }
  }
  throw new GraphQLError('The source Agent changed while it was being cloned; try again.', {
    extensions: { code: CLONE_SOURCE_CHANGED.graphqlCode, reason: CLONE_SOURCE_CHANGED.reason, retryable: CLONE_SOURCE_CHANGED.retryable },
  });
}

function mapUrnTaken(e: unknown): unknown {
  const meta = e as { code?: string; meta?: { target?: unknown } };
  if (meta?.code === 'P2002' && String(meta.meta?.target ?? '').includes('urn')) {
    return new GraphQLError('An Agent or memory with the derived URN already exists; choose another name or slug.', { extensions: { code: 'AGENT_URN_TAKEN' } });
  }
  return e;
}

/** The gates, re-run on the live transaction context after every wait (R144, R181, R170, R172, R147). */
async function authorizeClone(txCtx: Context, targetOrgId: string, ref: string, plan: Plan): Promise<void> {
  await requireOrgRole(txCtx, targetOrgId, 'ADMIN');
  const source = await txCtx.db.agent.findUnique({ where: { id: plan.sourceId } });
  await requireReadableAgent(txCtx, source, ref);
  const blockers = await cloneBlockers(txCtx.db, plan.sourceId, { kind: 'org', orgId: targetOrgId, ctx: txCtx });
  if (blockers.length) throw blockerError(blockers, ref);
  const memory = await txCtx.db.memory.findUnique({ where: { id: plan.systemMemoryId }, select: { isEncrypted: true, deletedAt: true } });
  if (!memory || memory.deletedAt) throw new AgentNotFoundError(ref);
  if (memory.isEncrypted) {
    throw new GraphQLError('This Agent holds encrypted content and cannot be cloned.', { extensions: { code: 'CLONE_ENCRYPTED_CONTENT' } });
  }
}

async function writeClone(
  ctx: Context,
  txCtx: Context,
  tx: Prisma.TransactionClient,
  target: { orgId: string; urn: string },
  plan: Plan,
  input: CloneAgentInput,
  seams: { afterBaseline: () => Promise<void> | undefined; afterCopy: () => Promise<void> | undefined },
) {
  const actor = ctx.userId ?? ctx.clientId ?? null;
  const source = await tx.agent.findUniqueOrThrow({ where: { id: plan.sourceId } });
  // The copy reconciles stamped source nodes (writes). Do it first so the baseline already includes it.
  await reconcileStampedSourceNodes(tx, plan.systemMemoryId);
  const read1 = await fingerprint(tx, plan);
  await seams.afterBaseline();

  // The target's URN is re-read under the org row's FOR SHARE lock: the pre-transaction read may predate a rename.
  const targetUrn = (await tx.organization.findUniqueOrThrow({ where: { id: target.orgId }, select: { urn: true } })).urn;
  const name = (input.name ?? '').trim() || source.name;
  const suppliedSlug = (input.slug ?? '').trim();
  // #5203 S3: with no slug supplied, the slug is DERIVED from the name and never refuses the clone
  // (hrn:node:hadronmemory.com:specs:cor:urn:010:01): it skips a reserved word, an Agent row holding the URN and a memory
  // holding `<urn>-system`, live or deleted. Not reclaiming a deleted holder (it stays restorable) is the #5203 gate's
  // choice (section 3), not spec text. Read under the org row's lock (the clone's anchors), as the URN is, with one query
  // per table per batch of candidates (#5300 item 2). A lost race is retried by cloneAgent in a fresh transaction.
  // A supplied slug keeps today's claim: reclaim a tombstone, refuse a live one.
  const urn = suppliedSlug
    ? `${targetUrn}:${deriveSlugFromName(suppliedSlug)}`
    : `${targetUrn}:${await nextFreeDerivedSlug(derivedSlugBase(name), agentTakenAmong(tx, targetUrn, { systemMemory: true }))}`;
  if (suppliedSlug) await claimUrn(tx, urn, ctx.userId);

  // #5015/#5016: one Agent more for the target organization, and its system memory copy's nodes, asked in the clone's one multi-key call
  // after every anchor and row lock and before the first insert. The copy's own memory is a `system` one and free.
  const memoryCopy = await cloneMemoryGraphInTx(tx, {
    extraOwnerChecks: [{ key: 'agents', amount: 1n }],
    ownerLimitCaller: ownerLimitCaller(ctx),
    sourceMemoryId: plan.systemMemoryId,
    name: `${name} System`,
    newUrn: `${urn}-system`,
    targetOrganizationId: target.orgId,
    ownerUserId: null,
    groupOwnerUserId: null,
    actorId: actor,
    copierReadableMemoryIds: await getAccessibleMemoryIds(txCtx),
  });

  const remap = (id: string | null) => (id ? memoryCopy.nodeIdMap.get(id) ?? null : null);
  const agent = await tx.agent.create({
    data: {
      id: generateId(),
      organizationId: target.orgId,
      urn,
      name,
      description: source.description,
      systemMemoryId: memoryCopy.memoryId,
      // R146: the Agent-create default, a creator-only draft; never the source's visibility.
      visibility: 'PERSONAL',
      type: source.type,
      surfaces: source.surfaces,
      usesTasks: source.usesTasks,
      registerDefaults: jsonOrDbNull(source.registerDefaults),
      installationPolicy: jsonOrDbNull(source.installationPolicy) as Prisma.InputJsonValue,
      memoryProvisioning: jsonOrDbNull(source.memoryProvisioning) as Prisma.InputJsonValue,
      personaRole: source.personaRole,
      tasksIndexRef: remap(source.tasksIndexRef),
      processesIndexRef: remap(source.processesIndexRef),
      clonedFromAgentRef: source.urn,
      createdBy: actor,
    },
    include: AGENT_INCLUDE,
  });

  // R156: linked memories stay links, copied verbatim; they are not copied as knowledge.
  const links = await tx.agentMemoryItem.findMany({ where: { agentId: plan.sourceId, deletedAt: null, memory: { deletedAt: null } } });
  const consumedLinks = links.map((l) => l.id);
  for (const l of links) {
    await tx.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: l.memoryId, role: l.role, createdBy: actor } });
  }

  const imports = await tx.agentImport.findMany({ where: { parentAgentId: plan.sourceId }, orderBy: { position: 'asc' } });
  const consumedImports = imports.map((i) => `${i.position}:${i.importedAgentId}`);
  for (const imp of imports) {
    await licenseFor(txCtx, tx, target.orgId, imp.importedAgentId, actor, CLONE_BLOCKER_CODES.IMPORT_UNUSABLE);
    await tx.agentImport.create({
      data: {
        parentAgentId: agent.id, importedAgentId: imp.importedAgentId, position: imp.position, required: imp.required,
        agentOrgGrantOrgId: target.orgId, agentOrgGrantAgentId: imp.importedAgentId, createdBy: actor,
      },
    });
  }

  if (source.extendsAgentId) {
    await licenseFor(txCtx, tx, target.orgId, source.extendsAgentId, actor, CLONE_BLOCKER_CODES.BASE_UNUSABLE);
    const base = await tx.agent.findUniqueOrThrow({ where: { id: source.extendsAgentId }, select: { urn: true } });
    await writeAgentBase(tx, { childId: agent.id, childRef: urn, baseId: source.extendsAgentId, baseRef: base.urn, createdBy: actor });
  }

  await seams.afterCopy();
  const read3 = await fingerprint(tx, plan);
  if (JSON.stringify(read1) !== JSON.stringify(read3)) throw new CloneRetry();
  // Membership. The copy reads each collection in its own statement, so a row that exists only while one of
  // them runs (a raw insert, then a delete) is in no endpoint hash. It is in what the copy consumed, though,
  // and absent from `read3`'s ids, which share a snapshot with the hash just compared. A row removed and put
  // back differs in `xmin` instead, so containment is the whole check.
  const heldNow = (key: string) => new Set((read3[key] ?? '').split(',').filter(Boolean));
  const consumed: Array<[string[], Set<string>]> = [
    [memoryCopy.consumed.nodeIds, heldNow('node_ids')],
    [memoryCopy.consumed.edgeIds, heldNow('edge_ids')],
    [memoryCopy.consumed.pendingEdgeIds, heldNow('pending_ids')],
    [consumedLinks, heldNow('link_ids')],
    [consumedImports, heldNow('import_keys')],
  ];
  if (consumed.some(([ids, held]) => ids.some((id) => !held.has(id)))) throw new CloneRetry();

  await tx.agentCloneAudit.create({
    data: {
      id: generateId(),
      actorUserId: ctx.userId ?? null,
      sourceAgentId: plan.sourceId,
      newAgentId: agent.id,
      targetOrgId: target.orgId,
      nodeCount: memoryCopy.nodeCount,
      edgeCount: memoryCopy.edgeCount,
      skippedEdgeCount: memoryCopy.skippedEdgeCount,
      importCount: imports.length,
      linkCount: links.length,
    },
  });
  // The base is written after the row, so the caller gets the row as it now stands.
  return tx.agent.findUniqueOrThrow({ where: { id: agent.id }, include: AGENT_INCLUDE });
}

/** A tombstoned Agent or system memory holding the SUPPLIED slug's URN is reclaimed (as createAgent does); a live one refuses. */
async function claimUrn(tx: Prisma.TransactionClient, urn: string, userId: string | null | undefined): Promise<void> {
  const existing = await tx.agent.findUnique({ where: { urn } });
  if (existing && !existing.deletedAt) throw new AgentUrnTakenError(urn);
  if (existing) {
    try {
      const reclaimed = await tx.agent.deleteMany({ where: { id: existing.id, installMemories: { none: {} } } });
      if (reclaimed.count === 0) throw new AgentUrnTakenError(urn);
    } catch {
      throw new AgentUrnTakenError(urn, `URN "${urn}" belongs to a deleted agent that still has Worker castings or retained install memories — their history keeps it reserved.`);
    }
  }
  const holder = await tx.memory.findUnique({ where: { urn: `${urn}-system` } });
  if (holder && !(holder.deletedAt && (await reclaimTombstonedMemory(tx, holder.id, [userId])))) {
    throw new AgentUrnTakenError(urn, `A memory with URN "${urn}-system" already exists`);
  }
}

/**
 * The authorized subscribe rule (amendment 3): classify, subscribe or provision where the rule allows it,
 * then re-classify and require LICENSED, so a revoke that lands between the two steps fails the clone
 * instead of cloning an unlicensed dependency. Inactive grants are refusals, never re-activated.
 */
async function licenseFor(
  txCtx: Context,
  tx: Prisma.TransactionClient,
  orgId: string,
  agentId: string,
  actor: string | null,
  refusal: typeof CLONE_BLOCKER_CODES.IMPORT_UNUSABLE | typeof CLONE_BLOCKER_CODES.BASE_UNUSABLE,
): Promise<void> {
  const unusable = () => new GraphQLError('A base or import of this Agent cannot be used by the target organization.', { extensions: { code: refusal } });
  const first = await classifyOrgAgentLicense(tx, orgId, agentId);
  if (first === 'SUBSCRIBABLE') await subscribeOrgToPublicAgentInTx(txCtx, tx, orgId, agentId, actor);
  else if (first === 'SAME_ORG_PROVISIONABLE') await ensureAgentOrgGrant(tx, orgId, agentId, { createdBy: actor });
  else if (first !== 'LICENSED') throw unusable();
  if ((await classifyOrgAgentLicense(tx, orgId, agentId)) !== 'LICENSED') throw unusable();
}
