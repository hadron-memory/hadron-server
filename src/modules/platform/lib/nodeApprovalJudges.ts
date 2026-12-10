/**
 * #6153 — `platform`'s rules on who may approve a node, as the judges `core`'s approval writer
 * (`approveNodeInTransaction`) asks at its two fixed points. Moved here verbatim from that writer, which asked them inline:
 *
 * - before the revision reconcile: the boot-prompt gate (#2043, R30) on the row it locks itself, and the one exception of a
 *   worker session's batch grant (#3823), which replaces the approver;
 * - on the live row re-read under the lock: a question log is never approved, and a question only through the caller's
 *   question gate (#1641, #4429); with no question gate (the bulk door) a question is refused.
 *
 * Only the two approval doors build these (`api/graphql/schema/resolvers.nodeApproval.ts`).
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { NodeApprovalRefusal, type NodeApprovalJudges } from '../../core/lib/nodeApproval.js';
import type { SnapshotEditor } from '../../core/lib/nodeRevisionSnapshot.js';
import { QUESTION_LOG_ROLE, isQuestionFamilyRole } from './questions/index.js';
import { isBootPromptRole, isCompiledBootPromptRole } from './bootPrompt.js';
import { boundWorkerId } from '../../../shared/lib/boundWorker.js';
import { findBatchGrant } from './grants/bootPromptGrant.js';
import { BOOT_PROMPT_APPROVAL_MESSAGES, type BootPromptApprovalGate } from './bootPromptApproval.js';

export interface NodeApprovalJudgeOptions {
  /** #2043 — the caller's boot-prompt approval decision for this memory (bootPromptApprovalGate). Required: no caller skips it. */
  bootPromptGate: BootPromptApprovalGate;
  /**
   * #3823 (Andi P2): whether the session behind this call has the standing a batch grant presupposes: a person's user behind it
   * and no App key, the same shape the batch COMPILE requires. Absent means false, so a caller that does not say never lifts.
   */
  workerSessionMayUseBatch?: boolean;
  /**
   * #1641 S5 (#4429) — approving a question: the caller's decider check, run on the locked row. Absent (bulk approval, any
   * caller that does not say): a question is refused. The gate sits before the revision check and before the "approval still
   * holds" early return, so an already approved revision still asks who is calling. It throws its own typed errors.
   */
  questionGate?: (tx: Prisma.TransactionClient, node: { id: string; memoryId: string }) => Promise<void>;
}

/** The judges for one approval call (or one bulk approval: the gate is decided once for the memory). */
export function nodeApprovalJudges(opts: NodeApprovalJudgeOptions): NodeApprovalJudges {
  return {
    async beforeReconcile(tx, { id: nodeId, memoryId }) {
      // #2043 (R30, cor:agt:040:18) — judged on the LOCKED row, before the revision
      // reconcile below can write anything: a refusal changes nothing.
      const gate = opts.bootPromptGate;
      if (gate.placed && gate.refusal) {
        const [row] = await tx.$queryRaw<Array<{ id: string; memory_id: string; loc: string; role: string | null; node_type: string | null }>>`
      SELECT id, memory_id, loc, role, node_type FROM nodes WHERE id = ${nodeId} AND memory_id = ${memoryId} AND deleted_at IS NULL FOR UPDATE`;
        if (row && isBootPromptRole(row.role)) {
          // #3823 (ruling 0267, cor:agt:040:18 r9, R30's one exception): a worker session approves a COMPILED prompt only under a live
          // batch grant that names it. The approval is recorded as the worker's, never as its holder's, and it never signs.
          const workerId = boundWorkerId();
          const batchGrantId = gate.refusal === 'BOOT_PROMPT_WORKER_SESSION_REFUSED' && workerId && opts.workerSessionMayUseBatch === true && isCompiledBootPromptRole(row.role)
            ? await findBatchGrant(tx, workerId, { id: row.id, memoryId: row.memory_id, loc: row.loc }, true)
            : null;
          if (!batchGrantId) throw new NodeApprovalRefusal(gate.refusal, BOOT_PROMPT_APPROVAL_MESSAGES[gate.refusal], { op: 'approve' });
          // The record names the grant that admitted it (no USE event: a batch grant has no use count).
          return { userId: null, info: `worker:${workerId} (batch grant ${batchGrantId})` } as SnapshotEditor;
        }
      }
      return undefined;
    },

    async onLockedRow(tx, { id: nodeId, memoryId, role }) {
      // #1641 §6.1a — a log holds settings, not a question, and is never approved (Baloo P3-4). A question is approved one at a
      // time, by one of its deciders, through the gate the caller passes (#4429): with no gate (bulk approval) it is refused, so a
      // memory writer cannot pre-stamp a question.
      if (role === QUESTION_LOG_ROLE) {
        throw new NodeApprovalRefusal('QUESTION_LOG_NOT_APPROVABLE', 'A question log holds settings, not a question; it is never approved.');
      }
      if (isQuestionFamilyRole(role)) {
        if (!opts.questionGate) {
          throw new NodeApprovalRefusal('QUESTION_NOT_APPROVABLE', 'A question is approved one at a time, by one of its deciders.');
        }
        await opts.questionGate(tx, { id: nodeId, memoryId });
      }
    },
  };
}
