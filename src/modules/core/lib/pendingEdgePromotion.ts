import type { PendingEdge, Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { db as defaultDb } from '../../../shared/integrations/db/client.js';
import { derivedEdgeLocForUpsert } from './edgeLocLookup.js';
import { lockEdgeEndpointMemories } from './edgeEndpointLock.js';
import { generateId } from '../../../shared/lib/id.js';
import { isAuthoredLoc } from './edgeLoc.js';
import { acquireLockSet, ancestorLocs } from './nodeSubtreeLock.js';

class PendingEdgePromotionPreflightStale extends Error {}
class PendingEdgePromotionLocCollision extends Error {}

const MAX_PENDING_EDGE_PROMOTION_RETRIES = 3;
const INITIAL_PENDING_EDGE_RETRY_DELAY_MS = 100;
const MAX_PENDING_EDGE_RETRY_DELAY_MS = 5_000;

// PendingEdge.targetId serves two different purposes: unresolved rows carry a
// node loc, while retryable promotion work carries a stable node id. Never
// infer which kind a row is from its value or from whether it happens to join
// nodes.id: an ordinary loc can equal an existing node's id. `@` is forbidden
// by validateLoc, so this marker is disjoint from every valid loc-keyed row.
export const PENDING_EDGE_STABLE_TARGET_PREFIX = '@node-id:';

export function pendingEdgeStableTargetKey(targetNodeId: string): string {
  return `${PENDING_EDGE_STABLE_TARGET_PREFIX}${targetNodeId}`;
}

export function pendingEdgeStableTargetId(targetKey: string): string | null {
  if (!targetKey.startsWith(PENDING_EDGE_STABLE_TARGET_PREFIX)) return null;
  const targetNodeId = targetKey.slice(PENDING_EDGE_STABLE_TARGET_PREFIX.length);
  return targetNodeId || null;
}

/** Recompute the dashboard count from the live queue rows it describes. */
export async function reconcilePendingEdgeCount(
  db: PrismaClient | Prisma.TransactionClient,
  memoryId: string,
): Promise<void> {
  await db.$executeRaw`
    UPDATE memories AS m
    SET pending_edge_count = (
      SELECT COUNT(*)::integer
      FROM pending_edges AS p
      JOIN nodes AS s ON s.id = p.source_id
      WHERE p.deleted_at IS NULL
        AND s.deleted_at IS NULL
        AND s.memory_id = m.id
    )
    WHERE m.id = ${memoryId}
  `;
}

/** Periodic repair also covers queue rows removed by an FK cascade. */
export async function reconcileAllPendingEdgeCounts(db: PrismaClient): Promise<void> {
  await db.$executeRaw`
    UPDATE memories AS m
    SET pending_edge_count = (
      SELECT COUNT(*)::integer
      FROM pending_edges AS p
      JOIN nodes AS s ON s.id = p.source_id
      WHERE p.deleted_at IS NULL
        AND s.deleted_at IS NULL
        AND s.memory_id = m.id
    )
    WHERE m.pending_edge_count IS DISTINCT FROM (
      SELECT COUNT(*)::integer
      FROM pending_edges AS p
      JOIN nodes AS s ON s.id = p.source_id
      WHERE p.deleted_at IS NULL
        AND s.deleted_at IS NULL
        AND s.memory_id = m.id
    )
  `;
}

/**
 * Delete the PendingEdges aimed at nodes a hard delete is about to erase
 * (#449). `targetId` is not a foreign key, so the row cascade never reaches
 * them, and a node-keyed row names its target in one of two forms: the raw
 * node id (git sync parks a frontmatter id that does not resolve yet) or the
 * stable `@node-id:` key (clone, promotion retries). Both are removed.
 * Loc-keyed rows are left alone on purpose: they wait for an ADDRESS, not for
 * the erased node, and a later node at that loc legitimately fulfils them.
 *
 * Run inside the hard delete's transaction, before or after the row delete.
 * Returns the source memories whose `pendingEdgeCount` the removal changed;
 * reconcile them after commit (`reconcilePendingEdgeCounts`) rather than here,
 * so the delete never takes other memories' rows mid-transaction.
 */
export async function deletePendingEdgesTargetingNodes(
  tx: Prisma.TransactionClient,
  nodeIds: readonly string[],
): Promise<string[]> {
  if (nodeIds.length === 0) return [];
  const targets = [...new Set(nodeIds)].flatMap((id) => [id, pendingEdgeStableTargetKey(id)]);
  const removed = await tx.$queryRaw<Array<{ memory_id: string }>>`
    WITH gone AS (
      DELETE FROM pending_edges WHERE target_id = ANY(${targets}::text[])
      RETURNING source_id
    )
    SELECT DISTINCT n.memory_id FROM gone JOIN nodes AS n ON n.id = gone.source_id`;
  return removed.map((r) => r.memory_id);
}

/** Recompute `pendingEdgeCount` for each memory (deduplicated); best-effort callers catch. */
export async function reconcilePendingEdgeCounts(
  db: PrismaClient | Prisma.TransactionClient,
  memoryIds: readonly string[],
): Promise<void> {
  for (const memoryId of [...new Set(memoryIds)].sort()) {
    await reconcilePendingEdgeCount(db, memoryId);
  }
}

async function consumePendingEdge(
  tx: Prisma.TransactionClient,
  pending: Pick<PendingEdge, 'id' | 'sourceId' | 'targetId'>,
  sourceMemoryId: string,
): Promise<boolean> {
  const deleted = await tx.pendingEdge.deleteMany({
    where: {
      id: pending.id,
      sourceId: pending.sourceId,
      targetId: pending.targetId,
      deletedAt: null,
    },
  });
  // The queue predates this counter and some writers never credited their
  // rows. Recompute instead of decrementing: a clamp prevents negatives but
  // can still steal another live row's credit.
  await reconcilePendingEdgeCount(tx, sourceMemoryId);
  return deleted.count === 1;
}

export async function retargetPendingEdgeToStableId(
  db: PrismaClient,
  pendingId: string,
  expectedTargetId: string,
  targetNodeId: string,
  sourceMemoryId: string,
): Promise<string | null> {
  return db.$transaction(async (tx) => {
    const pending = await tx.pendingEdge.findUnique({ where: { id: pendingId } });
    // This is a compare-and-swap against the promoter's outer snapshot. A
    // concurrent promoter may already have attached the row to a different
    // target incarnation; a stale retry must never overwrite that winner.
    if (!pending || pending.deletedAt || pending.targetId !== expectedTargetId) return null;

    const stableTargetKey = pendingEdgeStableTargetKey(targetNodeId);

    const duplicate = await tx.pendingEdge.findUnique({
      where: {
        sourceId_targetId: { sourceId: pending.sourceId, targetId: stableTargetKey },
      },
    });
    if (duplicate && duplicate.id !== pending.id) {
      if (!duplicate.deletedAt) {
        await consumePendingEdge(tx, pending, sourceMemoryId);
        return duplicate.id;
      }
      // The unique key includes tombstones, so a cancelled retry row can
      // otherwise block fresh durable work forever. Remove only the stale
      // duplicate we observed; if it changed concurrently, leave both rows to
      // the winning writer rather than consuming the current live work.
      const removedStaleDuplicate = await tx.pendingEdge.deleteMany({
        where: { id: duplicate.id, deletedAt: duplicate.deletedAt },
      });
      if (removedStaleDuplicate.count !== 1) return null;
    }

    const retargeted = await tx.pendingEdge.updateMany({
      where: {
        id: pending.id,
        sourceId: pending.sourceId,
        targetId: expectedTargetId,
        deletedAt: null,
      },
      data: { targetId: stableTargetKey },
    });
    return retargeted.count === 1 ? pending.id : null;
  });
}

/**
 * Promote one PendingEdge whose target is now known by stable node id.
 *
 * The endpoint memory keys and complete ancestor paths serialize this insert
 * with Channel reuse and subtree moves. A move is retried from fresh preflight;
 * deletion drops the now-unresolvable row. On repeated movement the pending
 * row is retargeted to the stable id and left as durable work for
 * `runPendingEdgePromotionSweep`; the timer is only a low-latency fast path.
 */
export async function promotePendingEdgeForTarget(
  pendingId: string,
  targetNodeId: string,
  opts: {
    db?: PrismaClient;
    retryDelayMs?: number;
    scheduleFastRetry?: boolean;
  } = {},
): Promise<void> {
  const db = opts.db ?? defaultDb;
  const retryDelayMs = opts.retryDelayMs ?? INITIAL_PENDING_EDGE_RETRY_DELAY_MS;

  for (let attempt = 0; ; attempt++) {
    const p = await db.pendingEdge.findUnique({
      where: { id: pendingId },
      include: { source: { select: { memoryId: true } } },
    });
    if (!p) return;
    const sourceMemoryId = p.source.memoryId;

    const [pSource, pTarget] = await Promise.all([
      db.node.findUnique({
        where: { id: p.sourceId },
        select: { id: true, loc: true, memoryId: true, deletedAt: true },
      }),
      db.node.findUnique({
        where: { id: targetNodeId },
        select: { id: true, loc: true, memoryId: true, deletedAt: true },
      }),
    ]);
    if (!pSource || pSource.deletedAt || !pTarget || pTarget.deletedAt) {
      const settled = await db.$transaction(async (tx) => {
        const endpointSnapshots = [pSource, pTarget].filter(
          (row): row is NonNullable<typeof row> => row != null,
        );
        await lockEdgeEndpointMemories(tx, [
          sourceMemoryId,
          ...endpointSnapshots.map((row) => row.memoryId),
        ]);
        await acquireLockSet(tx, endpointSnapshots.flatMap((row) => [
          ...ancestorLocs(row.loc).map((loc) => ({ memoryId: row.memoryId, loc })),
          { memoryId: row.memoryId, loc: row.loc },
        ]));

        const currentPending = await tx.pendingEdge.findUnique({ where: { id: p.id } });
        if (
          !currentPending ||
          currentPending.deletedAt ||
          currentPending.sourceId !== p.sourceId ||
          currentPending.targetId !== p.targetId ||
          currentPending.loc !== p.loc ||
          currentPending.name !== p.name
        ) {
          await reconcilePendingEdgeCount(tx, sourceMemoryId);
          return true;
        }

        const liveEndpoints = await tx.node.count({
          where: { id: { in: [p.sourceId, targetNodeId] }, deletedAt: null },
        });
        if (liveEndpoints === 2) return false;

        await consumePendingEdge(tx, currentPending, sourceMemoryId);
        return true;
      });
      if (!settled) continue;
      return;
    }

    try {
      const consumed = await db.$transaction(async (tx) => {
        await lockEdgeEndpointMemories(tx, [pSource.memoryId, pTarget.memoryId]);
        await acquireLockSet(tx, [
          ...ancestorLocs(pSource.loc).map((loc) => ({ memoryId: pSource.memoryId, loc })),
          { memoryId: pSource.memoryId, loc: pSource.loc },
          ...ancestorLocs(pTarget.loc).map((loc) => ({ memoryId: pTarget.memoryId, loc })),
          { memoryId: pTarget.memoryId, loc: pTarget.loc },
        ]);

        // The PendingEdge is part of the authoritative snapshot too. An
        // inline source update can deliberately remove it while this promoter
        // waits on the source-memory key (for example edges: []). Never
        // recreate that relationship from the stale outer `p` snapshot.
        const currentPending = await tx.pendingEdge.findUnique({ where: { id: p.id } });
        if (
          !currentPending ||
          currentPending.deletedAt ||
          currentPending.sourceId !== p.sourceId ||
          currentPending.targetId !== p.targetId ||
          currentPending.loc !== p.loc ||
          currentPending.name !== p.name
        ) {
          return false;
        }

        const currentRows = await tx.node.findMany({
          where: { id: { in: [pSource.id, pTarget.id] }, deletedAt: null },
          select: { id: true, loc: true, memoryId: true },
        });
        const currentById = new Map(currentRows.map((row) => [row.id, row]));
        const currentSource = currentById.get(pSource.id);
        const currentTarget = currentById.get(pTarget.id);

        if (
          (currentSource &&
            (currentSource.memoryId !== pSource.memoryId || currentSource.loc !== pSource.loc)) ||
          (currentTarget &&
            (currentTarget.memoryId !== pTarget.memoryId || currentTarget.loc !== pTarget.loc))
        ) {
          throw new PendingEdgePromotionPreflightStale();
        }

        if (currentSource && currentTarget) {
          // #4583: an edge the historical migration wrote under the other non-BMP spelling is the same edge.
          const pEdgeLoc = currentPending.loc ?? await derivedEdgeLocForUpsert(tx, {
            memoryId: currentSource.memoryId,
            sourceId: currentSource.id,
            targetId: currentTarget.id,
            sourceLoc: currentSource.loc,
            targetLoc: currentTarget.loc,
            name: currentPending.name,
          });
          const promotedEdge = await tx.edge.upsert({
            where: { loc_memoryId: { loc: pEdgeLoc, memoryId: currentSource.memoryId } },
            create: {
              id: generateId(),
              memoryId: currentSource.memoryId,
              sourceId: currentSource.id,
              targetId: currentTarget.id,
              loc: pEdgeLoc,
              locAuthored: isAuthoredLoc(currentPending.loc), // #2947: a loc the pending edge carried was supplied
              name: currentPending.name,
              description: currentPending.description,
              ...(currentPending.data != null
                ? { data: currentPending.data as Prisma.InputJsonValue }
                : {}),
            },
            update: {},
          });
          if (
            promotedEdge.deletedAt ||
            promotedEdge.sourceId !== currentSource.id ||
            promotedEdge.targetId !== currentTarget.id ||
            promotedEdge.name !== currentPending.name
          ) {
            throw new PendingEdgePromotionLocCollision(
              `Pending edge ${currentPending.id} cannot promote: edge loc ${pEdgeLoc} is already occupied`,
            );
          }
        }
        return consumePendingEdge(tx, currentPending, pSource.memoryId);
      });
      if (!consumed) return;
      return;
    } catch (error) {
      if (error instanceof PendingEdgePromotionPreflightStale) {
        if (attempt < MAX_PENDING_EDGE_PROMOTION_RETRIES) continue;

        const stablePendingId = await retargetPendingEdgeToStableId(
          db,
          p.id,
          p.targetId,
          targetNodeId,
          sourceMemoryId,
        );
        if (stablePendingId && opts.scheduleFastRetry !== false) {
          const timer = setTimeout(() => {
            void promotePendingEdgeForTarget(stablePendingId, targetNodeId, {
              db,
              retryDelayMs: Math.min(retryDelayMs * 2, MAX_PENDING_EDGE_RETRY_DELAY_MS),
            }).catch((retryError) => {
              console.error('[pending-edge-promotion] deferred retry failed', retryError);
            });
          }, retryDelayMs);
          timer.unref();
        }
        return;
      }
      throw error;
    }
  }
}
