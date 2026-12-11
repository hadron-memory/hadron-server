/**
 * A caller read or wrote nodes: the moment `core` announces to the modules above (#6153).
 *
 * `core`'s node doors call {@link nodesUsed} where they called the usage recorder of `analytics` directly before: after
 * a read returned its rows, after a write committed, with the request's outer client, without awaiting. What is
 * announced is `core`'s effect slot `nodesUsed` (`../needs.ts`, where the filler's contract is); `analytics` fills it
 * with its usage record.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { coreNeeds, type NodeRef, type NodeUse, type NodeUser } from '../needs.js';

/**
 * Announce that `user` read or wrote `nodes`. Returns at once. One node or a list; `null` or `undefined` (a door whose
 * row did not narrow to a {@link NodeRef}) announces nothing. Every filler is called in the order it was provided,
 * synchronously, and is not awaited; this function adds no error handling of its own (a filler never throws).
 */
export function nodesUsed(
  db: PrismaClient,
  use: NodeUse,
  nodes: NodeRef | readonly NodeRef[] | null | undefined,
  user: NodeUser,
): void {
  if (!nodes) return;
  const list: readonly NodeRef[] = Array.isArray(nodes) ? nodes : [nodes as NodeRef];
  for (const filler of coreNeeds.each('nodesUsed')) filler(db, use, list, user);
}

/**
 * Narrow an arbitrary row to a {@link NodeRef}, or `null` when it lacks one of the three fields. A list surface projects
 * nodes with varying `select` sets; one that omits `memoryId` must announce no use rather than a use with no memory.
 */
export function toNodeRef(row: unknown): NodeRef | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.loc !== 'string') return null;
  if (typeof r.memoryId !== 'string') return null;
  return { id: r.id, loc: r.loc, memoryId: r.memoryId };
}

/** {@link toNodeRef} over a list, dropping rows that don't qualify. */
export function toNodeRefs(rows: readonly unknown[]): NodeRef[] {
  return rows.map(toNodeRef).filter((r): r is NodeRef => r !== null);
}
