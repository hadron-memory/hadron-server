import { GraphQLError } from 'graphql';
import type { ApprovalHashFields } from '../../../lib/approvalHash.js';
import type { Context } from './resolvers.helpers.js';
import {
  requireCallerIdentity,
  concealUnreadableDenial,
  isMemoryHiddenForWrite,
  isMemoryReadableCached,
  requireMemoryWriteAccess,
  withoutRequestCaches,
} from './resolvers.helpers.js';
import { resolveNodeRefForCaller } from './resolvers.nodeRefAccess.js';
import { resolveNodeUrnField, resolveRevisionEditor, typeResolvers } from '../../../../../composition/api/graphql/schema/resolvers.types.js';
import { withAuthorizedMemoryTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { memoryAuthorityAnchors } from '../../../../platform/api/graphql/schema/installMemory.js';
import { STALE_ABSTRACT_BLOCKS_MINT, inMintScope, inMintScopeSql } from '../../../lib/mintScope.js';
import { resolveMemoryRef } from '../../../lib/entityRef/memoryRef.js';
import { MemoryNotFoundError } from '../../../lib/asset/gate.js';
import { NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { sessionKeyCache } from '../../../lib/sessionKeyCache.js';
import type { EncryptionKey } from '../../../../../shared/lib/crypto.js';
import { editorFromAuth } from '../../../lib/nodeRevisionSnapshot.js';
import { COMMENT_NODE_TYPE } from '../../../lib/comments/index.js';
import { NOT_QUESTION_FAMILY_WHERE, QUESTION_FAMILY_WHERE, QUESTION_ROLE } from '../../../../platform/lib/questions/index.js';
import { unresolvedFeedbackOf, type UnresolvedFeedbackRow } from '../../../lib/comments/summary.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { AmbiguousLegacyUrnError } from '../../../../../shared/lib/entityRef/errors.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../../../shared/lib/urn.js';
import { toNaiveUtc } from '../../../../platform/lib/sessionActivity.js';
import { pendingEdgeStableTargetId } from '../../../lib/pendingEdgePromotion.js';
import { isAbstractUnverified } from '../../../lib/contentHash.js';
import { computeApprovalHash } from '../../../lib/approvalHash.js';
import { SCANNED_FIELDS, findNodeUrnTokens, foreignNodeUrn } from '../../../lib/nodeUrnTokens.js';
import {
  MINT_NODE_SELECT, beginMintChecks, type MintFinding, type MintOpenQuestions,
} from '../../../lib/hooks/nodeMint.js';
import {
  approvalFieldsOf,
  approvalHoldsFor,
  approvalRecordOf,
  approvalStateOf,
  approveNodeInTransaction,
  checkNodeIntegrity,
  loadApprovedSnapshots,
  NODE_APPROVAL_ROW_SELECT,
  NodeApprovalRefusal,
  type NodeApprovalRecord,
  type NodeApprovalRow,
  type NodeIntegrityResult,
} from '../../../lib/nodeApproval.js';
import { bootPromptApprovalGate } from '../../../../platform/lib/bootPromptApproval.js';
import { questionApprovalGate } from '../../../../platform/api/graphql/schema/resolvers.questions.js';

/**
 * #1591 — the approval policy: may this caller approve nodes of this memory?
 * Holger's ruling (#1447 round 3, question 1): any writer of the memory, the
 * author included. The ONE place that decides it, so a later MemoryConfig
 * setting changes it here and nowhere else.
 */
export async function mayApproveNodes(ctx: Context, memoryId: string): Promise<void> {
  await requireMemoryWriteAccess(ctx, memoryId);
}

/**
 * #2043 — the pooled pre-check before an approval's fenced transaction. An
 * install memory's write decision on the pooled client is honoured only as a
 * pre-flight for a door that rechecks inside its own fenced transaction (#2064);
 * both approval doors recheck {@link mayApproveNodes} under
 * `withAuthorizedMemoryTx`, so they may opt in. Without it no App manager could
 * approve anything in an install memory.
 */
function mayApproveNodesPreflight(ctx: Context, memoryId: string): Promise<void> {
  return mayApproveNodes({ ...ctx, installWritePreflight: true }, memoryId);
}

function bootPromptRefusalToGraphQL(error: NodeApprovalRefusal): GraphQLError {
  return new GraphQLError(error.message, { extensions: { code: error.code, op: 'approve' } });
}

const BOOT_PROMPT_REFUSALS = new Set<string>(['BOOT_PROMPT_WORKER_SESSION_REFUSED', 'BOOT_PROMPT_APPROVAL_FORBIDDEN']);

/**
 * #1591 — the mint policy: may this caller mint the nodes of this memory?
 * Holger's ruling (#1447 round 3, question 2a): any writer of the memory. The
 * ONE place that decides it, for a later MemoryConfig setting.
 */
export async function mayMintNodes(ctx: Context, memoryId: string): Promise<void> {
  await requireMemoryWriteAccess(ctx, memoryId);
}

/** E1: no approval-derived hashes for encrypted memories, even with a cached key. */
async function requirePlainApprovalMemory(ctx: Context, memoryId: string): Promise<null> {
  const memory = await ctx.db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { isEncrypted: true } });
  if (!memory.isEncrypted) return null;
  throw new GraphQLError('Approval and integrity verification are not applicable to encrypted memories.', { extensions: { code: 'ENCRYPTED_MEMORY_NOT_APPLICABLE', memoryId } });
}

function nodeNotFound(_nodeRef: string): GraphQLError {
  return new GraphQLError('Node not found', { extensions: { code: 'NODE_NOT_FOUND' } });
}

function refusalToGraphQL(error: NodeApprovalRefusal, nodeRef: string): GraphQLError {
  return new GraphQLError(error.message, { extensions: { code: error.code, nodeRef, ...error.details } });
}

/** Resolve a node ref to its live id + memory, answering every miss as NODE_NOT_FOUND. */
async function resolveLiveNode(ctx: Context, nodeRef: string): Promise<{ id: string; memoryId: string }> {
  let id: string;
  try {
    ({ id } = await resolveNodeRefForCaller(ctx, nodeRef));
  } catch (error) {
    if (error instanceof NodeNotFoundError) throw nodeNotFound(nodeRef);
    throw error;
  }
  const node = await ctx.db.node.findUnique({ where: { id }, select: { memoryId: true, deletedAt: true } });
  if (!node || node.deletedAt) throw nodeNotFound(nodeRef);
  return { id, memoryId: node.memoryId };
}

/** A receipt row: the node's identity plus its approval. */
async function receiptOf(ctx: Context, node: NodeApprovalRow) {
  return {
    nodeId: node.id,
    loc: node.loc,
    urn: await resolveNodeUrnField(node, ctx),
    approval: approvalRecordOf(node)!,
  };
}

/**
 * Run the tamper check over loaded rows of ONE memory, decrypting live and
 * snapshot text. A snapshot captured in another memory (before a move) is
 * decrypted with that memory's key; when it is encrypted and its key isn't
 * available the snapshot is treated as not retained, never hashed as
 * ciphertext, which would read as a false TAMPERED.
 */
async function integrityOf(ctx: Context, memoryId: string, nodes: NodeApprovalRow[], key: EncryptionKey | null) {
  const snapshots = await loadApprovedSnapshots(ctx.db, nodes);
  const foreign = [...new Set([...snapshots.values()].flat()
    .map((s) => s.memoryId)
    .filter((id): id is string => id != null && id !== memoryId))];
  const encryptedForeign = new Set((await ctx.db.memory.findMany({
    where: { id: { in: foreign }, isEncrypted: true },
    select: { id: true },
  })).map((m) => m.id));
  const snapshotFields = (snapshot: { memoryId: string | null; name: string; abstract: string | null; content: string | null }) => {
    const sourceId = snapshot.memoryId ?? memoryId;
    if (sourceId === memoryId) return approvalFieldsOf(snapshot, key);
    if (!encryptedForeign.has(sourceId)) return approvalFieldsOf(snapshot, null);
    const foreignKey = sessionKeyCache.getByMemoryId(sourceId);
    return foreignKey ? approvalFieldsOf(snapshot, foreignKey) : null;
  };
  return nodes.map((node) => {
    const evidence = (snapshots.get(node.id) ?? []).map(snapshotFields);
    // A snapshot whose key is unavailable is treated as not retained, never hashed as ciphertext.
    return checkNodeIntegrity(node, approvalFieldsOf(node, key), evidence.filter((f): f is ApprovalHashFields => f != null));
  });
}

async function integrityCheckView(ctx: Context, result: NodeIntegrityResult, memoryId: string) {
  return { ...result, urn: await resolveNodeUrnField({ loc: result.loc, memoryId }, ctx) };
}

export const nodeApprovalQueries = {
  /**
   * #1591 — the tamper check for one node: recompute its approval hash and
   * compare it with the approval on record. Read-gated like a node read; a
   * pure read (no reconcile, no writes).
   */
  verifyNode: async (_: unknown, { nodeRef }: { nodeRef: string }, ctx: Context) => {
    const { id, memoryId } = await resolveLiveNode(ctx, nodeRef);
    if (!(await isMemoryReadableCached(ctx, memoryId))) throw nodeNotFound(nodeRef);
    const key = await requirePlainApprovalMemory(ctx, memoryId);
    // Pinned to the memory the read gate admitted, and live: a node moved into
    // another memory since the gate must not disclose that memory's loc or a
    // hash of its text (Atilla/Chip, PR #1592).
    const node = await ctx.db.node.findFirst({
      where: { id, memoryId, deletedAt: null },
      select: NODE_APPROVAL_ROW_SELECT,
    });
    if (!node) throw nodeNotFound(nodeRef);
    const [result] = await integrityOf(ctx, memoryId, [node], key);
    return integrityCheckView(ctx, result!, memoryId);
  },

  /** #1591 — the tamper check over every live node of a memory. */
  verifyMemoryNodes: async (_: unknown, { memoryRef }: { memoryRef: string }, ctx: Context) => {
    const { id: memoryId } = await resolveMemoryRef(ctx.db, memoryRef);
    if (!(await isMemoryReadableCached(ctx, memoryId))) throw new MemoryNotFoundError(memoryRef);
    const key = await requirePlainApprovalMemory(ctx, memoryId);
    // #1607 — comments are never approved, so they are outside the tamper
    // check entirely (cor:dmo:110:06), not reported as NOT_APPROVED.
    const nodes = await ctx.db.node.findMany({
      where: { memoryId, deletedAt: null, nodeType: { not: COMMENT_NODE_TYPE } },
      orderBy: { loc: 'asc' },
      select: NODE_APPROVAL_ROW_SELECT,
    });
    const results = await integrityOf(ctx, memoryId, nodes, key);
    const count = (state: NodeIntegrityResult['state']) => results.filter((r) => r.state === state).length;
    return {
      checked: results.length,
      intact: count('INTACT'),
      tampered: count('TAMPERED'),
      superseded: count('SUPERSEDED'),
      notApproved: count('NOT_APPROVED'),
      problems: await Promise.all(
        results.filter((r) => r.state !== 'INTACT').map((r) => integrityCheckView(ctx, r, memoryId)),
      ),
    };
  },
};

export const nodeApprovalMutations = {
  /**
   * #1591 — approve a node's CURRENT revision. `revision`, when given, must
   * still be current (`REVISION_MISMATCH` otherwise), so an approver approves
   * the text they read. Idempotent: an approved revision keeps its approval.
   * Gated by {@link mayApproveNodes} under the memory's authority anchors.
   */
  approveNode: async (
    _: unknown,
    { nodeRef, revision }: { nodeRef: string; revision?: number | null },
    ctx: Context,
  ) => {
    requireCallerIdentity(ctx);
    const { id, memoryId } = await resolveLiveNode(ctx, nodeRef);
    if (await isMemoryHiddenForWrite(ctx, memoryId, 'node')) throw nodeNotFound(nodeRef);
    // Authorize before looking at key availability, so a reader of an
    // encrypted memory meets FORBIDDEN whether or not a key is cached
    // (@copilot, PR #1592). Re-checked inside the fenced transaction below.
    await mayApproveNodesPreflight(ctx, memoryId);
    await requirePlainApprovalMemory(ctx, memoryId);
    // E1 intentionally never supplies a decryption key to the approval writer.
    const key = null;
    // #2043 (Dara P2-1): an install memory's App/Agent authority in the opening ordered anchor set.
    const authorityAnchors = await memoryAuthorityAnchors(ctx.db, ctx, memoryId);
    try {
      const { node } = await withAuthorizedMemoryTx(
        ctx, memoryId, authorityAnchors,
        async (txCtx) => { await mayApproveNodes(txCtx, memoryId); await requirePlainApprovalMemory(txCtx, memoryId); },
        async (tx, txCtx) => approveNodeInTransaction(tx, id, {
          memoryId, approver: editorFromAuth(ctx), key, expectedRevision: revision,
          bootPromptGate: await bootPromptApprovalGate(txCtx, memoryId),
          workerSessionMayUseBatch: !!ctx.userId && !ctx.appKeyId,
          questionGate: questionApprovalGate(txCtx),
        }),
      );
      return receiptOf(ctx, node);
    } catch (error) {
      if (error instanceof NodeApprovalRefusal) {
        if (BOOT_PROMPT_REFUSALS.has(error.code)) throw bootPromptRefusalToGraphQL(error);
        throw error.code === 'NODE_NOT_FOUND' ? nodeNotFound(nodeRef) : refusalToGraphQL(error, nodeRef);
      }
      throw error;
    }
  },

  /**
   * #1591 — approve the current revision of every live node of a memory in
   * the mint scope (unminted, or minted and changed since, #1612) that isn't
   * approved yet, in one transaction. Placeholders are skipped and reported.
   */
  approveMemoryNodes: async (_: unknown, { memoryRef }: { memoryRef: string }, ctx: Context) => {
    requireCallerIdentity(ctx);
    const { id: memoryId } = await resolveMemoryRef(ctx.db, memoryRef);
    await concealUnreadableDenial(ctx, memoryId, memoryRef, () => mayApproveNodesPreflight(ctx, memoryId));
    await requirePlainApprovalMemory(ctx, memoryId);
    // E1 intentionally never supplies a decryption key to the approval writer.
    const key = null;
    // #2043 (Dara P2-1): an install memory's App/Agent authority in the opening ordered anchor set.
    const authorityAnchors = await memoryAuthorityAnchors(ctx.db, ctx, memoryId);
    const outcome = await withAuthorizedMemoryTx(
      ctx, memoryId, authorityAnchors,
      async (txCtx) => { await mayApproveNodes(txCtx, memoryId); await requirePlainApprovalMemory(txCtx, memoryId); },
      async (tx, txCtx) => {
        // #2043 — decided once for the memory, inside this transaction, and applied to each locked row.
        const bootPromptGate = await bootPromptApprovalGate(txCtx, memoryId);
        // Lock in id order, so two bulk approvals cannot deadlock each other.
        // #1591, #1612: the nodes the next mint would stamp (unminted, or minted
        // and edited since / with no recorded revision) are approved in bulk.
        const ids = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM nodes WHERE memory_id = ${memoryId} AND deleted_at IS NULL AND ${inMintScopeSql}
            AND node_type <> ${COMMENT_NODE_TYPE}
            AND NOT (role IS NOT NULL AND (role = ${QUESTION_ROLE} OR role LIKE ${`${QUESTION_ROLE}.%`}))
          ORDER BY id FOR UPDATE`;
        // #1641 §6.1a — bulk approval never approves a question or a log: each
        // question approval is an individual act by one of its deciders. They
        // are skipped and reported (bounded), and never locked here.
        const skippedQuestionCount = await tx.node.count({ where: { memoryId, deletedAt: null, ...QUESTION_FAMILY_WHERE } });
        const skippedQuestions = skippedQuestionCount === 0 ? [] : (await tx.node.findMany({
          where: { memoryId, deletedAt: null, ...QUESTION_FAMILY_WHERE },
          select: { loc: true },
          orderBy: { loc: 'asc' },
          take: 50,
        })).map((n) => n.loc);
        const approved: NodeApprovalRow[] = [];
        const skippedPlaceholders: string[] = [];
        // #2043 (R30) — placed boot prompts this caller may not approve are skipped and reported.
        const skippedBootPrompts: string[] = [];
        let alreadyApprovedCount = 0;
        const now = new Date();
        for (const { id } of ids) {
          try {
            const result = await approveNodeInTransaction(tx, id, {
              memoryId, approver: editorFromAuth(ctx), key, now, bootPromptGate, workerSessionMayUseBatch: !!ctx.userId && !ctx.appKeyId,
            });
            if (result.approvedNow) approved.push(result.node);
            else alreadyApprovedCount += 1;
          } catch (error) {
            if (!(error instanceof NodeApprovalRefusal)) throw error;
            if (error.code === 'NODE_IS_PLACEHOLDER') {
              const { loc } = await tx.node.findUniqueOrThrow({ where: { id }, select: { loc: true } });
              skippedPlaceholders.push(loc);
            } else if (BOOT_PROMPT_REFUSALS.has(error.code)) {
              const { loc } = await tx.node.findUniqueOrThrow({ where: { id }, select: { loc: true } });
              skippedBootPrompts.push(loc);
            } else {
              throw error;
            }
          }
        }
        // #1607 (cor:dmo:110:07) — open discussion on the nodes in bulk scope,
        // as a warning. Read under the same lock as the approvals it annotates.
        const scoped = await tx.node.findMany({ where: { id: { in: ids.map((r) => r.id) } }, select: { id: true, loc: true } });
        const unresolvedFeedback = (await unresolvedFeedbackOf(tx, scoped)).map((f) => ({ ...f, memoryId }));
        return { approved, skippedPlaceholders, skippedBootPrompts, alreadyApprovedCount, unresolvedFeedback, skippedQuestionCount, skippedQuestions };
      },
      { timeout: 120_000 },
    );
    const byLoc = (a: { loc: string }, b: { loc: string }) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0);
    return {
      approvedCount: outcome.approved.length,
      approved: await Promise.all([...outcome.approved].sort(byLoc).map((n) => receiptOf(ctx, n))),
      alreadyApprovedCount: outcome.alreadyApprovedCount,
      skippedPlaceholders: outcome.skippedPlaceholders.sort(),
      skippedQuestionCount: outcome.skippedQuestionCount,
      skippedQuestions: outcome.skippedQuestions,
      skippedBootPromptCount: outcome.skippedBootPrompts.length,
      skippedBootPrompts: outcome.skippedBootPrompts.sort().slice(0, 50),
      unresolvedFeedback: outcome.unresolvedFeedback,
    };
  },
};

const MINT_SELECT = {
  mintedAt: true, mintedBy: true, mintedByInfo: true, mintedRevNo: true, mintedHash: true,
} as const;

type MintParent = { id: string } & Partial<{
  mintedAt: Date | null;
  mintedBy: string | null;
  mintedByInfo: string | null;
  mintedRevNo: number | null;
  mintedHash: string | null;
}>;

/** The NodeMintStatus projection of a node's mint columns. */
function mintStatusOf(row: Required<Omit<MintParent, 'id'>> | null) {
  if (!row?.mintedAt) {
    return { minted: false, mintedAt: null, mintedBy: null, mintedByInfo: null, revision: null, hash: null };
  }
  return {
    minted: true,
    mintedAt: row.mintedAt,
    mintedBy: row.mintedBy,
    mintedByInfo: row.mintedByInfo,
    revision: row.mintedRevNo,
    hash: row.mintedHash,
  };
}

type ApprovalParent = { id: string; revSeq: number; memoryId?: string } & Partial<Pick<NodeApprovalRow,
  'approvedRevNo' | 'contentRevSeq' | 'approvedBy' | 'approvedByInfo' | 'approvedAt' | 'approvalHash'>>;

const APPROVAL_SELECT = {
  approvedRevNo: true, contentRevSeq: true, approvedBy: true, approvedByInfo: true, approvedAt: true, approvalHash: true,
} as const;

type StatusColumns = 'approval' | 'mint';
type ColumnRow = Record<string, unknown> & { id: string; memoryId: string };
type ColumnBatch = { pending: Map<string, Array<(row: ColumnRow | null) => void>>; failures: Array<(e: unknown) => void> };
const columnBatches = new WeakMap<Context, Map<StatusColumns, ColumnBatch>>();

/**
 * #1596 — the approval/mint columns of a node whose GraphQL parent was
 * selected without them. Every miss of one KIND (approval or mint) in one
 * tick of a request shares ONE `findMany`: a page asking for both statuses
 * costs one fallback query per kind, not one per node. A later tick opens a
 * new batch, never joining a flushed one. This bounds only the column
 * fallback: an approved node's `approvalStatus` still runs the per-node
 * `Node.revision` reconcile.
 *
 * Pinned to the parent's memory when the parent carries it: a node moved to
 * another memory after the page was gated reads as having no record rather
 * than disclosing the new home's columns (the post-gate re-read rule,
 * `findings:post-gate-reread-pinned-to-gated-memory-and-live-row`). Soft-deleted
 * rows are deliberately NOT excluded: a trash read still shows its status,
 * exactly as the per-node `findUnique` this replaces did.
 */
function loadStatusColumns(ctx: Context, kind: StatusColumns, id: string, memoryId: string | undefined): Promise<ColumnRow | null> {
  let byKind = columnBatches.get(ctx);
  if (!byKind) {
    byKind = new Map();
    columnBatches.set(ctx, byKind);
  }
  let batch = byKind.get(kind);
  if (!batch) {
    const fresh: ColumnBatch = { pending: new Map(), failures: [] };
    batch = fresh;
    byKind.set(kind, fresh);
    setImmediate(() => {
      byKind!.delete(kind);
      void flushStatusColumns(ctx, kind, fresh);
    });
  }
  const target = batch;
  return new Promise<ColumnRow | null>((resolve, reject) => {
    const waiters = target.pending.get(id) ?? [];
    waiters.push(resolve);
    target.pending.set(id, waiters);
    target.failures.push(reject);
  }).then((row) => (row && memoryId !== undefined && row.memoryId !== memoryId ? null : row));
}

async function flushStatusColumns(ctx: Context, kind: StatusColumns, batch: ColumnBatch): Promise<void> {
  try {
    const rows = await ctx.db.node.findMany({
      where: { id: { in: [...batch.pending.keys()] } },
      select: { id: true, memoryId: true, ...(kind === 'approval' ? APPROVAL_SELECT : MINT_SELECT) },
    });
    const byId = new Map(rows.map((r) => [r.id, r as ColumnRow]));
    for (const [id, waiters] of batch.pending) for (const resolve of waiters) resolve(byId.get(id) ?? null);
  } catch (error) {
    for (const reject of batch.failures) reject(error);
  }
}

/**
 * #1856 — one tick of keyed lookups for a request, flushed in ONE query. The same shape as
 * {@link loadStatusColumns}: keyed on the request's Context, opened on the first key, flushed on the next
 * macrotask, and DELETED at flush. Nothing survives the tick: a later call opens a fresh batch and reads
 * the database again, so no answer is reused across ticks, let alone across requests (the issue's
 * guard). A failed flush rejects every waiter; nothing falls back to a default.
 */
type TickBatch<V> = { pending: Map<string, Array<(v: V) => void>>; failures: Array<(e: unknown) => void> };

function tickLoad<V>(
  registry: WeakMap<Context, TickBatch<V>>,
  ctx: Context,
  key: string,
  flush: (keys: string[]) => Promise<Map<string, V>>,
  absent: V,
): Promise<V> {
  let batch = registry.get(ctx);
  if (!batch) {
    const fresh: TickBatch<V> = { pending: new Map(), failures: [] };
    batch = fresh;
    registry.set(ctx, fresh);
    setImmediate(() => {
      registry.delete(ctx);
      flush([...fresh.pending.keys()]).then(
        (found) => {
          for (const [k, waiters] of fresh.pending) for (const resolve of waiters) resolve(found.has(k) ? found.get(k)! : absent);
        },
        (error) => {
          for (const reject of fresh.failures) reject(error);
        },
      );
    });
  }
  const target = batch;
  return new Promise<V>((resolve, reject) => {
    const waiters = target.pending.get(key) ?? [];
    waiters.push(resolve);
    target.pending.set(key, waiters);
    target.failures.push(reject);
  });
}

const encryptedBatches = new WeakMap<Context, TickBatch<boolean>>();

/**
 * Read the memory state rather than trusting decrypted parent projections. #1856: batched per request,
 * so a page asking both status fields pays one memory query, plus one node query for the parents
 * selected without their memoryId, instead of about two per node. Both steps run in the SAME flush, so a
 * page that mixes the two parent shapes still pays one memory query. The flag is always the STORED
 * `memory.isEncrypted`, never a field on the parent; a missing node or memory reads as not encrypted,
 * exactly as the per-node lookups this replaces did.
 */
function encryptedStatusParent(ctx: Context, n: { id: string; memoryId?: string }): Promise<boolean> {
  const key = n.memoryId ? `m:${n.memoryId}` : `n:${n.id}`;
  return tickLoad(encryptedBatches, ctx, key, async (keys) => {
    const nodeIds = keys.filter((k) => k.startsWith('n:')).map((k) => k.slice(2));
    const memoryOfNode = new Map<string, string>();
    if (nodeIds.length > 0) {
      const rows = await ctx.db.node.findMany({ where: { id: { in: nodeIds } }, select: { id: true, memoryId: true } });
      for (const r of rows) memoryOfNode.set(r.id, r.memoryId);
    }
    const memoryIds = new Set([
      ...keys.filter((k) => k.startsWith('m:')).map((k) => k.slice(2)),
      ...memoryOfNode.values(),
    ]);
    const encrypted = new Set<string>();
    if (memoryIds.size > 0) {
      const rows = await ctx.db.memory.findMany({ where: { id: { in: [...memoryIds] } }, select: { id: true, isEncrypted: true } });
      for (const r of rows) if (r.isEncrypted === true) encrypted.add(r.id);
    }
    const out = new Map<string, boolean>();
    for (const k of keys) {
      const memoryId = k.startsWith('m:') ? k.slice(2) : memoryOfNode.get(k.slice(2));
      out.set(k, memoryId !== undefined && encrypted.has(memoryId));
    }
    return out;
  }, false);
}

export const nodeApprovalFieldResolvers = {
  Node: {
    /**
     * #1591 — whether the node's current revision is approved. Compared with
     * the RECONCILED revision (`Node.revision`), so a node changed outside a
     * revisioned writer never reads as approved.
     *
     * #1596: a node with no approval is NOT_APPROVED at every revision, so the
     * reconcile (a locking transaction per node) runs only when there is an
     * approval to compare. That keeps a list page of mostly unapproved nodes
     * from paying one transaction per row.
     */
    approvalStatus: async (n: ApprovalParent, args: unknown, ctx: Context) => {
      if (await encryptedStatusParent(ctx, n)) return { state: 'NOT_APPLICABLE', approval: null };
      const row = 'approvedRevNo' in n && n.approvedRevNo !== undefined && n.contentRevSeq !== undefined
        ? n
        : await loadStatusColumns(ctx, 'approval', n.id, n.memoryId);
      const approval = row ? approvalRecordOf(row as Parameters<typeof approvalRecordOf>[0]) : null;
      if (approval?.revision == null) return { state: 'NOT_APPROVED' as const, approval };
      // Reconcile first: an out-of-band change moves the content boundary
      // (#1611), so a reconcile that ran here makes the columns read above stale.
      const revision = await (typeResolvers.Node.revision as (p: unknown, a: unknown, c: Context) => Promise<number>)(n, args, ctx);
      const current = revision === n.revSeq
        ? row
        : await loadStatusColumns(ctx, 'approval', n.id, n.memoryId);
      const currentApproval = current ? approvalRecordOf(current as Parameters<typeof approvalRecordOf>[0]) : approval;
      return {
        state: approvalStateOf({
          approvedRevNo: currentApproval?.revision ?? null,
          contentRevSeq: (current?.contentRevSeq as number | undefined) ?? Number.MAX_SAFE_INTEGER,
        }),
        approval: currentApproval,
      };
    },
    /** #1591 — whether the node is minted, and the record of it. */
    mintStatus: async (n: MintParent & { memoryId?: string }, _: unknown, ctx: Context) => {
      if (await encryptedStatusParent(ctx, n)) return mintStatusOf(null);
      const row = n.mintedAt !== undefined
        ? n
        : await loadStatusColumns(ctx, 'mint', n.id, n.memoryId);
      return mintStatusOf(row as Required<Omit<MintParent, 'id'>> | null);
    },
  },
  NodeApproval: {
    approvedBy: (a: NodeApprovalRecord, _: unknown, ctx: Context) =>
      a.approvedBy ? resolveRevisionEditor(ctx, [a.approvedBy]) : null,
  },
  NodeMintStatus: {
    mintedBy: (m: { mintedBy: string | null }, _: unknown, ctx: Context) =>
      m.mintedBy ? resolveRevisionEditor(ctx, [m.mintedBy]) : null,
  },
};

// ─── Minting (#1591; `core`'s since #6153) ───────────────────────────────────

type MintReport = {
  memoryId: string;
  dryRun: boolean;
  minted: boolean;
  blockers: MintFinding[];
  staleAbstracts: MintFinding[];
  staleAbstractsBlock: boolean;
  openQuestions: MintOpenQuestions;
  /** #1591 — how many nodes this call minted (0 on a dry run or refusal). */
  mintedCount: number;
  /** #1591 — the locs this call minted, or would mint on a dry run, by loc. */
  mintLocs: string[];
  /** #1612 — the minted nodes in scope again (edited since, or no recorded revision), by loc. */
  remintLocs: string[];
  /** #1612 — how many of the stamped nodes were re-mints; a subset of mintedCount. */
  remintedCount: number;
  /** #1607 — nodes in scope with open discussion: a warning, never a blocker (cor:dmo:110:07). */
  unresolvedFeedback: UnresolvedFeedbackRow[];
};

/** How many blockers a refusal carries in its error extensions (the dry run has them all). */
const MINT_REFUSAL_BLOCKER_CAP = 50;

/**
 * Hold a corpus still for a mint's check-and-flip, WITHOUT relying on writers
 * to cooperate (@codex P2s, PR #1462). The earlier fence was a memory-row lock
 * that conflicted with the FOR SHARE every *cooperating* node write takes, and
 * review found one direct writer after another that takes none (an extraction,
 * a Channel message post). So the fence is the mint's own:
 * - the memory row FOR UPDATE, which conflicts with the FOR KEY SHARE that the
 *   `nodes.memory_id` foreign key takes on every insert or move INTO the
 *   memory, whatever code path issues it;
 * - then every node row of the memory, tombstones included, FOR UPDATE, which
 *   blocks every update, revival or delete of an existing node, and every edge
 *   write naming one as an endpoint (the edge FKs take FOR KEY SHARE on nodes).
 *
 * Memory first waits out cooperating writers, which hold the memory before
 * their node rows. A writer holding a node row while it waits on the memory
 * (a move, an extraction) would be a lock cycle, so the node locks give up
 * after 500ms, under Postgres's default 1s deadlock_timeout, and the mint
 * refuses as retryable rather than a deadlock abort landing on the writer.
 */
async function fenceCorpusForMint(tx: Prisma.TransactionClient, memoryId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
  await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
  try {
    await tx.$queryRaw`SELECT id FROM nodes WHERE memory_id = ${memoryId} ORDER BY id FOR UPDATE`;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && (e.meta as { code?: string } | undefined)?.code === '55P03') {
      throw new GraphQLError('A write to this corpus is in flight, so it cannot be minted this moment. Retry.', {
        extensions: { code: 'SPEC_CORPUS_BUSY', memoryId },
      });
    }
    throw e;
  }
  await tx.$executeRaw`SET LOCAL lock_timeout TO DEFAULT`;
}

/**
 * #1591 — mint every live node of a memory in the mint scope, after its checks.
 * `mintMemoryNodes` and the older `mintSpecCorpus` are this one operation.
 *
 * Scope (Holger's #1447 round-3 ruling 2b, widened by #1612, cor:dmo:120:06):
 * the memory's live nodes with no `mintedAt`, plus minted nodes with no
 * recorded revision or changed since ({@link inMintScope}); a re-mint keeps the
 * first mint's time and minter and advances the revision and hash. Findings are reported only for those nodes; a node minted
 * earlier neither blocks nor is linted again, so an existing corpus's legacy
 * issues cannot block minting its new specs. The scans still read the whole
 * memory, because a new spec's citation of a minted one must resolve.
 *
 * Blocks (a real run refuses `SPEC_CORPUS_MINT_BLOCKED` while any hold):
 * a placeholder; a reference to a missing spec or a placeholder; one of the
 * four server lint rules over the citation-shaped nodes; `NOT_APPROVED`, a node whose
 * current revision is not approved (ruling 2c); and `CITES_UNMINTED`, an edge
 * into another memory's node that is not minted yet ("a minted node may not
 * cite an unminted one"). A citation inside the memory cannot be unminted
 * after the mint, since every node in scope is minted together. A TEXT
 * citation of another memory's node is not resolved by the reference scan,
 * so it is not checked here (#1591 follow-up).
 *
 * Stale abstracts are reported, never blocking (cor:dmo:120:07), over every node
 * in the mint scope (#3436, ruling 0215): a minted, unchanged node is outside it,
 * and `spec validate` is the whole-memory audit.
 *
 * By any writer of the memory ({@link mayMintNodes}, ruling 2a). The check and
 * the stamp run inside {@link fenceCorpusForMint}, so no write lands between
 * the report and the mint, and each node is stamped with the revision and
 * approval hash the check just accepted. A dry run only reads. Each spec it
 * mints is permanent from then on (#6210, `SPEC_MINTED_PERMANENT`); a mint
 * record on a node that is not a spec protects nothing.
 *
 * @throws GraphQLError `SPEC_CORPUS_BUSY` (retryable) when a node of the
 *   memory stays locked by an in-flight write.
 */
/** The mint certifies an approval hash computed over plaintext, so an encrypted memory is not minted. */
async function refuseEncryptedMint(tx: Prisma.TransactionClient, memoryId: string): Promise<void> {
  const memory = await tx.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { isEncrypted: true } });
  if (memory.isEncrypted) {
    throw new GraphQLError('Minting does not support encrypted memories.', {
      extensions: { code: 'SPEC_CORPUS_ENCRYPTED_UNSUPPORTED', memoryId },
    });
  }
}

async function mintMemoryNodes(
  ctx: Context,
  memoryRef: string,
  dryRun: boolean,
): Promise<MintReport> {
  requireCallerIdentity(ctx);
  const { id } = await resolveMemoryRef(ctx.db, memoryRef);
  await concealUnreadableDenial(ctx, id, memoryRef, () => mayMintNodes(ctx, id));

  return ctx.db.$transaction(async (tx) => {
    if (dryRun) await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR NO KEY UPDATE`;
    else await fenceCorpusForMint(tx, id);
    const txCtx = withoutRequestCaches(ctx, tx);
    // Re-authorize under the lock: an org transfer or a lost membership may
    // have committed between the check above and this lock.
    await concealUnreadableDenial(txCtx, id, memoryRef, () => mayMintNodes(txCtx, id));
    // The modules above check first, as the corpus scan did when this operation was `specs`' own: it re-reads
    // encryption under the lock just taken and refuses an encrypted memory before any node is read.
    const checksFromAbove = await beginMintChecks(txCtx, id);
    // With no module registered the same refusal is `core`'s: the approval hash below is computed over plaintext.
    await refuseEncryptedMint(tx, id);
    // #1607 (cor:dmo:110:06, 120:06) — comments are outside minting entirely:
    // not in scope, not linted, never a blocker, never stamped. #1641 — nor
    // questions and their logs: a question's evidence is its deciders'
    // approval or signature, never a corpus mint.
    const nodes = await tx.node.findMany({
      where: { memoryId: id, deletedAt: null, nodeType: { not: COMMENT_NODE_TYPE }, AND: [NOT_QUESTION_FAMILY_WHERE] },
      orderBy: { loc: 'asc' },
      select: MINT_NODE_SELECT,
    });
    const inScope = nodes.filter(inMintScope);
    const inScopeIds = new Set(inScope.map((n) => n.id));
    const inScopeLocs = new Set(inScope.map((n) => n.loc));
    const blockers: MintFinding[] = [];
    for (const n of inScope) {
      if (n.isPlaceholder) {
        blockers.push({ kind: 'PLACEHOLDER', loc: n.loc, rule: null, message: 'reserved citation with no spec written', targetLoc: null });
      }
    }
    // The reference scan, the lint and the open questions are the registered modules' (`specs`): their blockers
    // take the place they always had in the report, after the placeholders and before the approval findings.
    const fromAbove = await checksFromAbove({ nodes, inScopeIds, inScopeLocs });
    for (const blocker of fromAbove.blockers) blockers.push(blocker);
    // An approval that no longer covers the text is TAMPERED, not merely
    // not approved, when the retained evidence says the approved text was
    // altered outside the revision system (cor:dmo:120:05).
    const approvedSnapshots = await loadApprovedSnapshots(tx, inScope);
    for (const n of inScope) {
      if (n.isPlaceholder) continue;
      if (n.approvedRevNo != null && !approvalHoldsFor(n)) {
        const evidence = (approvedSnapshots.get(n.id) ?? [])
          .map((s) => ({ title: s.name, abstract: s.abstract, content: s.content }));
        const live = { title: n.name, abstract: n.abstract, content: n.content };
        if (checkNodeIntegrity(n, live, evidence).state === 'TAMPERED') {
          blockers.push({
            kind: 'TAMPERED', loc: n.loc, rule: null, targetLoc: null,
            message: `revision ${n.approvedRevNo} changed after it was approved, outside the revision system; re-approve it`,
          });
          continue;
        }
      }
      if (approvalHoldsFor(n)) {
        // The approval still covers the text (no content change since it was
        // recorded, #1611), but a write outside the
        // revision system leaves that boundary unchanged: recompute the hash
        // the mint is about to certify (Atilla, PR #1593). The memory is
        // plaintext here (an encrypted one is refused above).
        const actual = computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content });
        if (actual !== n.approvalHash) {
          blockers.push({
            kind: 'TAMPERED', loc: n.loc, rule: null, targetLoc: null,
            message: `revision ${n.revSeq} changed after it was approved, outside the revision system; re-approve it`,
          });
        }
        continue;
      }
      blockers.push({
        kind: 'NOT_APPROVED', loc: n.loc, rule: null, targetLoc: null,
        message: n.approvedRevNo === null
          ? `revision ${n.revSeq} is not approved`
          : `revision ${n.revSeq} is not approved (revision ${n.approvedRevNo} was)`,
      });
    }
    // An edge from a node in scope into another memory's live node that is
    // not minted yet. Only a memory the caller can read is classified (an
    // unreadable target already blocks as MISSING above, uniformly); naming it
    // by URN discloses nothing the edge row and the read gate do not already.
    const foreignTargets = await tx.edge.findMany({
      where: {
        deletedAt: null,
        source: { memoryId: id, deletedAt: null, id: { in: [...inScopeIds] } },
        target: { memoryId: { not: id }, deletedAt: null, isPlaceholder: false, mintedAt: null },
      },
      select: {
        source: { select: { loc: true } },
        target: { select: { loc: true, memoryId: true, memory: { select: { urn: true } } } },
      },
      orderBy: { id: 'asc' },
    });
    for (const e of foreignTargets) {
      if (!(await isMemoryReadableCached(txCtx, e.target.memoryId))) continue;
      const targetUrn = foreignNodeUrn(e.target.memory.urn, e.target.loc);
      blockers.push({
        kind: 'CITES_UNMINTED', loc: e.source.loc, rule: null, targetLoc: targetUrn,
        message: `edge points at ${targetUrn}, which is not minted yet`,
      });
    }
    // #1594 (cor:dmo:120:07, R205) — a text citation or a live pending edge
    // with a stable `@node-id:` target counts like an edge. A target the
    // caller cannot read is skipped with NO finding (not MISSING, unlike the
    // edge above): the mint result must not reveal whether it exists
    // (cor:api:140:03). Every resolver failure is dropped for the same reason.
    const citing = new Map<string, Array<{ sourceLoc: string; what: string }>>();
    const noteCiting = (targetId: string, sourceLoc: string, what: string) => {
      const list = citing.get(targetId) ?? [];
      list.push({ sourceLoc, what });
      citing.set(targetId, list);
    };
    const resolvedByUrn = new Map<string, string | null>();
    for (const n of inScope) {
      for (const field of SCANNED_FIELDS) {
        for (const urn of findNodeUrnTokens(n[field])) {
          let targetId = resolvedByUrn.get(urn);
          if (targetId === undefined) {
            targetId = await resolveNodeRefForCaller(txCtx, urn).then((r) => r.id, (e: unknown) => {
              // Only the resolver's documented "no such citation" refusals are
              // dropped (they must look like nothing is there). Anything else
              // is an infrastructure fault: abort, never mint past a citation
              // we could not check.
              if (e instanceof NodeNotFoundError || e instanceof AmbiguousLegacyUrnError
                || e instanceof UrnNotQualifiedError || e instanceof UrnParseError) return null;
              throw e;
            });
            resolvedByUrn.set(urn, targetId);
          }
          if (targetId !== null) noteCiting(targetId, n.loc, `${field} cites`);
        }
      }
    }
    const scopeLocById = new Map(inScope.map((n) => [n.id, n.loc]));
    const pendingStable = await tx.pendingEdge.findMany({
      where: { deletedAt: null, sourceId: { in: [...inScopeIds] } },
      select: { sourceId: true, targetId: true },
      orderBy: { id: 'asc' },
    });
    for (const p of pendingStable) {
      const stableId = pendingEdgeStableTargetId(p.targetId);
      if (stableId !== null) noteCiting(stableId, scopeLocById.get(p.sourceId) ?? '', 'pending edge points at');
    }
    if (citing.size > 0) {
      const targets = await tx.node.findMany({
        where: { id: { in: [...citing.keys()] }, memoryId: { not: id }, deletedAt: null, isPlaceholder: false, mintedAt: null },
        select: { id: true, loc: true, memoryId: true, memory: { select: { urn: true } } },
        orderBy: { id: 'asc' },
      });
      for (const t of targets) {
        // The RESOLVED node's own memory decides, never the memory the
        // address named: an alias can point anywhere.
        if (!(await isMemoryReadableCached(txCtx, t.memoryId))) continue;
        const targetUrn = foreignNodeUrn(t.memory.urn, t.loc);
        const seen = new Set<string>();
        for (const c of citing.get(t.id) ?? []) {
          const key = `${c.sourceLoc} ${c.what}`;
          if (seen.has(key)) continue;
          seen.add(key);
          blockers.push({
            kind: 'CITES_UNMINTED', loc: c.sourceLoc, rule: null, targetLoc: targetUrn,
            message: `${c.what} ${targetUrn}, which is not minted yet`,
          });
        }
      }
    }
    // #3436 (ruling 0215, cor:dmo:120:06/:07): every node in the mint's scope, not only the spec-shaped
    // ones; a minted, unchanged node is outside the scope, and `spec validate` stays the whole-memory audit.
    const staleAbstracts: MintFinding[] = inScope
      .filter((n) => isAbstractUnverified(n))
      .map((n) => ({
        kind: 'STALE_ABSTRACT' as const, loc: n.loc, rule: null, targetLoc: null,
        message: 'the abstract was written for an earlier body; re-affirm or rewrite it',
      }));
    if (STALE_ABSTRACT_BLOCKS_MINT) for (const blocker of staleAbstracts) blockers.push(blocker);

    const openQuestions = fromAbove.openQuestions;

    // New nodes and re-mints are reported apart; mintedCount counts both.
    const mintLocs = inScope.filter((n) => n.mintedAt === null).map((n) => n.loc);
    const remintLocs = inScope.filter((n) => n.mintedAt !== null).map((n) => n.loc);
    const report: MintReport = {
      memoryId: id, dryRun, minted: false, blockers,
      staleAbstracts, staleAbstractsBlock: STALE_ABSTRACT_BLOCKS_MINT, openQuestions,
      mintedCount: 0, remintedCount: 0, mintLocs, remintLocs,
      unresolvedFeedback: (await unresolvedFeedbackOf(tx, inScope)).map((f) => ({ ...f, memoryId: id })),
    };
    if (dryRun) return report;
    if (blockers.length > 0) {
      throw new GraphQLError(
        `Minting refused: ${blockers.length} blocking item(s) remain. Run mintMemoryNodes with dryRun: true for the full report.`,
        {
          extensions: {
            code: 'SPEC_CORPUS_MINT_BLOCKED',
            memoryId: id,
            blockerCount: blockers.length,
            blockers: blockers.slice(0, MINT_REFUSAL_BLOCKER_CAP),
          },
        },
      );
    }
    if (inScope.length === 0) return report;
    const now = new Date();
    const minter = editorFromAuth(ctx);
    // Every node in scope passed NOT_APPROVED and TAMPERED under this fence,
    // so each one's approval still covers its current text (no content change
    // since it was recorded, #1611) and its stored hash equals the text being
    // minted: stamp the current revision and that hash.
    const ids = [...inScopeIds];
    const mintedCount = await tx.$executeRaw`
      UPDATE nodes SET
        minted_at = COALESCE(minted_at, ${toNaiveUtc(now)}::timestamp),
        minted_by = CASE WHEN minted_at IS NULL THEN ${minter.userId ?? null}::text ELSE minted_by END,
        minted_by_info = CASE WHEN minted_at IS NULL THEN ${minter.userId ? null : minter.info ?? 'unknown'}::text ELSE minted_by_info END,
        minted_rev_no = rev_seq,
        minted_hash = approval_hash
      WHERE memory_id = ${id} AND deleted_at IS NULL AND ${inMintScopeSql}
        AND id = ANY(${ids}::text[]) AND approved_rev_no >= content_rev_seq AND approval_hash IS NOT NULL`;
    if (mintedCount !== ids.length) {
      // Unreachable under the fence; refuse rather than mint a partial set.
      throw new Error(`Mint stamped ${mintedCount} of ${ids.length} nodes; the memory changed under the fence`);
    }
    // #5063 (Xan R4a): the legacy corpus stamp is no longer written — the
    // `minted_at` stamped on the nodes above IS the record. The memory row
    // still bumps so change feeds see the mint.
    await tx.memory.update({ where: { id }, data: { updatedAt: now } });
    return { ...report, minted: true, mintedCount, remintedCount: remintLocs.length };
  }, { timeout: 120_000 });
}

export const nodeMintMutations = {
  /** #1591 — mint every unminted live node of a memory. See {@link mintMemoryNodes}. */
  mintMemoryNodes: (
    _: unknown,
    { memoryRef, dryRun }: { memoryRef: string; dryRun?: boolean | null },
    ctx: Context,
  ): Promise<MintReport> => mintMemoryNodes(ctx, memoryRef, !!dryRun),

  /**
   * #1448, generalized by #1591: the same operation as `mintMemoryNodes`, kept
   * under its original name for the shipped CLI (`hadron spec mint`).
   */
  mintSpecCorpus: (
    _: unknown,
    { memoryRef, dryRun }: { memoryRef: string; dryRun?: boolean | null },
    ctx: Context,
  ): Promise<MintReport> => mintMemoryNodes(ctx, memoryRef, !!dryRun),
};
