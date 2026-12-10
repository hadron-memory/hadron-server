/**
 * #1591 — the two approval doors, `approveNode` and `approveMemoryNodes`. #6153 moved them up from `core`: they apply
 * `platform`'s rules on who may approve (boot prompts, #2043 and #3823; questions, #1641 and #4429), which `core`'s approval
 * writer asks as the judges it is given (`lib/nodeApprovalJudges.ts`). `core` keeps the writer, the approval policy
 * (`mayApproveNodes`), the integrity reads and the field resolvers.
 */
import { GraphQLError } from 'graphql';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireCallerIdentity, concealUnreadableDenial, isMemoryHiddenForWrite } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import {
  mayApproveNodes,
  nodeNotFound,
  receiptOf,
  requirePlainApprovalMemory,
  resolveLiveNode,
} from '../../../../core/api/graphql/schema/resolvers.nodeApproval.js';
import { withAuthorizedMemoryTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { memoryAuthorityAnchors } from './installMemory.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { editorFromAuth } from '../../../../core/lib/nodeRevisionSnapshot.js';
import { COMMENT_NODE_TYPE } from '../../../../core/lib/comments/index.js';
import { QUESTION_FAMILY_WHERE, QUESTION_ROLE } from '../../../lib/questions/index.js';
import { unresolvedFeedbackOf } from '../../../../core/lib/comments/summary.js';
import { approveNodeInTransaction, NodeApprovalRefusal, type NodeApprovalRow } from '../../../../core/lib/nodeApproval.js';
import { bootPromptApprovalGate } from '../../../lib/bootPromptApproval.js';
import { nodeApprovalJudges } from '../../../lib/nodeApprovalJudges.js';
import { questionApprovalGate } from './resolvers.questions.js';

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

function refusalToGraphQL(error: NodeApprovalRefusal, nodeRef: string): GraphQLError {
  return new GraphQLError(error.message, { extensions: { code: error.code, nodeRef, ...error.details } });
}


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
          judges: nodeApprovalJudges({
            bootPromptGate: await bootPromptApprovalGate(txCtx, memoryId),
            workerSessionMayUseBatch: !!ctx.userId && !ctx.appKeyId,
            questionGate: questionApprovalGate(txCtx),
          }),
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
   * Approve eligible live nodes in one transaction; comments and questions
   * are excluded and placeholders and other ineligible nodes are reported.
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
        // #6153: the judges carry it; no question gate, so a question reaching the writer is refused.
        const judges = nodeApprovalJudges({ bootPromptGate, workerSessionMayUseBatch: !!ctx.userId && !ctx.appKeyId });
        // Lock in id order, so two bulk approvals cannot deadlock each other.
        // #6252: every live node is in the bulk-approval scope.
        const ids = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM nodes WHERE memory_id = ${memoryId} AND deleted_at IS NULL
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
              memoryId, approver: editorFromAuth(ctx), key, now, judges,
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
