/**
 * Reusing the URN of a soft-deleted memory (#1468, hadron-internal#70, hadron-internal#75).
 *
 * Moved here from `specs` by #6153, unchanged: it is `core`'s own operation and was kept beside the minted-spec
 * guard only because it calls it. It now asks `core`'s own moment (`assertMemoryMayBeRemoved`).
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { assertMemoryMayBeRemoved } from './guardMoments.js';

/**
 * Whether `callerUserId` may reuse this soft-deleted memory's URN (hadron-internal#70; cor:dmo:010:04, cor:acl:010:02). A personal or
 * private memory (the rows that carry a `userId`) is reused by that user only; org-shared memories (no `userId`) keep the door's own gate.
 * Any other caller gets the answer a live holder of the URN gets.
 */
export function tombstoneReclaimableBy(
  tombstone: { userId: string | null },
  callerUserId: string | null | undefined,
): boolean {
  return tombstone.userId === null || tombstone.userId === callerUserId;
}

/**
 * Hard-delete a SOFT-DELETED memory to reclaim its URN for a new one (#1468):
 * the tombstone-reclaim step of createMemory, cloneMemory, extract, App-memory
 * provisioning and owner-namespace merges. The FK cascade erases its nodes, so
 * a memory a module above holds (one that contains a question; a mint-stamped
 * corpus still holding a protected spec) is refused.
 *
 * Locks the memory row `FOR UPDATE` (the delete's own strength, so a filler's
 * `FOR SHARE` re-enters) and re-checks it is still a tombstone: a row revived
 * since the caller's unlocked read is left alone. Returns whether it deleted.
 *
 * `reclaimers` are the users this door acts for (hadron-internal#75; the rule of
 * tombstoneReclaimableBy, judged on the locked row): a personal or private
 * tombstone (one with a `userId`) is removed only when its user is among them,
 * otherwise it is left alone and the call answers false, as for a live holder.
 * A tombstone with no `userId` is the door's own gate's to judge.
 */
export async function reclaimTombstonedMemory(
  tx: Prisma.TransactionClient,
  memoryId: string,
  reclaimers: ReadonlyArray<string | null | undefined>,
): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ deleted_at: Date | null; user_id: string | null }>>`
    SELECT deleted_at, user_id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
  if (!row || row.deleted_at === null) return false;
  if (row.user_id !== null && !reclaimers.includes(row.user_id)) return false;
  await assertMemoryMayBeRemoved(tx, memoryId, 'reclaim the address of the deleted corpus holding', {
    includeTombstones: true,
  });
  await tx.memory.delete({ where: { id: memoryId } });
  return true;
}
