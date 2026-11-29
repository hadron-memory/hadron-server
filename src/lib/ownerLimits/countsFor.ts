/**
 * #5434 and #5506 (owner limits; Holger's answer A on cor:acl:150:02): the owner a memory's contents COUNT FOR in the `nodes` and
 * `assetBytes` limits. The nodes and the files' bytes in a user's personal memory made under an Agent (`memories.user_memory_of_agent_id`
 * set and `user_id` set) count toward that USER, not toward the Agent's organization (or the person who owns the Agent). Every other
 * memory counts for its stored owner (`organization_id` XOR `owner_user_id`). The STORED owner is not changed: it still decides billing,
 * asset ownership, transfers and access; only the counts and the doors that judge them follow this one function.
 *
 * Two forms of the same rule, so they cannot drift: {@link countedFor} (the SQL predicate on a `memories` row aliased `o`, used by both
 * `nodes` count paths and the `assetBytes` count) and {@link countsForOwnerOf} (the row-level form every door reads). Tests hold the two to
 * one answer (`resolvers.agentMemoryNodesCountForUser5434.test.ts`, `assetBytesCountsFor5506.test.ts`).
 * `nodeBytes` is report-only and still counts for the stored owner; the ruling covers it too, so when it gets a limit and doors its count
 * moves to {@link countedFor} and its doors read {@link countsForOwnerOf}.
 */
import { Prisma } from '../../generated/prisma/index.js';
import { ownerRefOf, type OwnerRef } from '../owner.js';

/**
 * The memory columns the rule reads. All four are REQUIRED (#5506, the `?? null` class of hadron-internal#92): a row read without the
 * per-Agent columns must not read as "not a per-Agent memory" and fall back to the stored owner, so leaving one unselected is a compile
 * error here and, for a row that reaches this function through a cast, a thrown error in {@link countsForOwnerOf}.
 */
export interface CountsForRow {
  organizationId: string | null;
  ownerUserId: string | null;
  userId: string | null;
  userMemoryOfAgentId: string | null;
}

/** A user's own memory under an Agent: the shape whose nodes and files count for the user. A row with no `user_id` falls back to its stored owner. */
export const isPerUserAgentMemory = (m: CountsForRow): boolean => m.userMemoryOfAgentId != null && m.userId != null;

/**
 * The owner `m`'s nodes and files count for, or null for a row that names none (a gone row). Refuses (throws) when either per-Agent column
 * is `undefined`: a caller that did not select it gets an error, never the stored owner.
 */
export function countsForOwnerOf(m: CountsForRow): OwnerRef | null {
  if (m.userId === undefined || m.userMemoryOfAgentId === undefined) {
    throw new Error('countsForOwnerOf: the memory row must carry userId and userMemoryOfAgentId (the counts-for owner reads both)');
  }
  if (isPerUserAgentMemory(m)) return { userId: m.userId as string };
  return ownerRefOf(m);
}

/**
 * The SQL form of {@link countsForOwnerOf} on a `memories` row aliased `o`: "this memory's nodes and files count for `owner`". Branches
 * on the owner's kind first and on the per-Agent shape second, so two NULL owner columns never match (finding
 * `org-xor-owner-null-comparison-bypass`). The columns are constants; the ids are bound.
 */
export function countedFor(owner: OwnerRef): Prisma.Sql {
  const perUserAgent = Prisma.sql`(o.user_memory_of_agent_id IS NOT NULL AND o.user_id IS NOT NULL)`;
  return 'organizationId' in owner
    ? Prisma.sql`(o.organization_id = ${owner.organizationId} AND NOT ${perUserAgent})`
    : Prisma.sql`((o.owner_user_id = ${owner.userId} AND NOT ${perUserAgent}) OR (${perUserAgent} AND o.user_id = ${owner.userId}))`;
}
