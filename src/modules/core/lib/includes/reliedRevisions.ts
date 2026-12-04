import type { Prisma } from '../../../../generated/prisma/index.js';
import { newestApprovedRevisionOf } from '../nodeApproval.js';
import {
  INCLUDE_RETENTION_PARSER_VERSION, INCLUDE_RETENTION_SCHEMA_VERSION, IncludeRetentionInactiveError,
} from './structuralReferences.js';

/**
 * #2063 R1 / cor:dmo:150:07: internal, access-free retention calculation. Only
 * revision numbers leave this function; it never returns foreign source metadata.
 * Soft-deleted sources AND their tombstoned memories remain reliance owners.
 * Capture-memory scoping prevents a moved node's foreign history from entering
 * this set. Signed-only is ignored as in the shared include selector (D7).
 *
 * Caller must hold the outer include-history fence. No production caller exists
 * in R1. Xabat's #36825 gate conditions: (1) the O(1) generation check is the
 * sole reliance gate; (2) verifyIncludeCoverage is REQUIRED before any ACTIVE
 * transition in R3, under the same fence; (3) no R4 caller may land before R2
 * atomically maintains coverage or dirty-stamps the generation. This split
 * does not establish activation or complete production coverage. Ralion ruling
 * 6408559830 extends (3): every address-graph change (node appearance, rename,
 * move, delete, restore or purge; memory rename/move/delete; alias add/remove)
 * must atomically rebind affected references or dirty the generation in R2.
 * The R3 verifier re-resolves even NULL bindings before ACTIVE; it cannot make
 * an already-ACTIVE inventory safe against subsequent unstamped changes.
 */
export async function reliedRevisionsOf(
  tx: Prisma.TransactionClient,
  targetNodeId: string,
  captureMemoryId: string,
): Promise<Set<number>> {
  const generation = await tx.includeRetentionGeneration.findUnique({ where: { id: 'singleton' } });
  if (!generation || generation.state !== 'ACTIVE'
    || generation.schemaVersion !== INCLUDE_RETENTION_SCHEMA_VERSION
    || generation.parserVersion !== INCLUDE_RETENTION_PARSER_VERSION
    || generation.verifiedBindingGeneration !== generation.bindingGeneration) throw new IncludeRetentionInactiveError();


  const target = await tx.node.findUnique({ where: { id: targetNodeId }, select: { memoryId: true, loc: true } });
  const result = new Set<number>();
  if (!target || target.memoryId !== captureMemoryId) return result;
  // DISTINCT in SQL, with no take/LIMIT: high fan-in cannot truncate reliance.
  const references = await tx.$queryRaw<Array<{ pinnedRevNo: number | null; approved: boolean }>>`
    SELECT DISTINCT pinned_rev_no AS "pinnedRevNo", requires_approved AS approved
    FROM include_references
    WHERE target_memory_id = ${target.memoryId} AND target_loc = ${target.loc}`;
  let approved = false;
  for (const reference of references) {
    if (reference.pinnedRevNo !== null) result.add(reference.pinnedRevNo);
    else if (reference.approved) approved = true;
  }
  if (approved) {
    // Same predicate/selector as S2; no decrypt-to-qualify branch and no inference
    // from where the approval was recorded: since #5481 the served snapshot is the
    // newest revision an approval is recorded at, which may be a later non-content
    // revision that carries it forward.
    const selected = await newestApprovedRevisionOf(tx, targetNodeId);
    if (selected.truncated) throw new IncludeRetentionInactiveError();
    if (selected.found?.source === 'snapshot') result.add(selected.found.revNo);
  }
  return result;
}
