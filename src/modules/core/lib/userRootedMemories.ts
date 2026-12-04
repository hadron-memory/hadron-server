/**
 * #5683 (ruling D-2026-12-01-R3, hrn:node:hadronmemory.com:specs:cor:urn:010:01 and :030:01): the private memory an
 * encrypted promotion roots under a user's handle (#5671) is ORGANIZATION-owned (`organization_id` set, `owner_user_id`
 * null, `user_id` the person), so the cascades that select by `owner_user_id` never see it. A handle rename and an
 * account merge move it with the user, and the old address stays an alias; an organization rename never moves it
 * (`propagateOrgUrnRename`).
 *
 * The set is decided ONCE and locked (hrn:node:hadronmemory.com:hadron-server:findings:rename-cascade-two-statements-race-5671):
 * the caller's alias write and its rewrite both name these ids, so the two statements cannot disagree.
 */
import type { Prisma } from '../../../generated/prisma/index.js';

export interface UserRootedMemory { id: string; urn: string; deletedAt: Date | null }

/**
 * The user's promoted private memories whose URN root is `root` (the handle being left), locked FOR UPDATE in id order.
 * A root equal to the organization's own URN is the promotion's organization-root fallback, not a user root, and an
 * owner-owned memory is the existing cascade's. `root` must be normalized (lowercase).
 */
export async function lockUserRootedMemories(
  tx: Prisma.TransactionClient,
  userId: string,
  root: string | null,
): Promise<UserRootedMemory[]> {
  if (!root) return [];
  const rows = await tx.$queryRaw<Array<{ id: string; urn: string; deleted_at: Date | null }>>`
    SELECT m.id, m.urn, m.deleted_at FROM memories m JOIN organizations o ON o.id = m.organization_id
    WHERE m.class = 'private' AND m.user_id = ${userId} AND m.owner_user_id IS NULL
      AND strpos(m.urn, ':') > 0 AND split_part(m.urn, ':', 1) = ${root} AND lower(o.urn) <> ${root}
    ORDER BY m.id
    FOR UPDATE OF m
  `;
  return rows.map((r) => ({ id: r.id, urn: r.urn, deletedAt: r.deleted_at }));
}
