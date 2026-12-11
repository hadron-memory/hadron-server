/**
 * Removing a memory: the moment `core` asks the modules above (#6153), and the tombstone reclaim that rests on it.
 *
 * Every door that deletes a memory's row, soft or hard, directly or through the cascade of its owner, calls one of
 * the two asks here first, inside its transaction. What is asked is `core`'s required slot `beforeMemoryRemoved`
 * (`../needs.ts`, where the filler's contract is); `platform` fills it for a memory that contains a question.
 *
 * `tombstoneReclaimableBy` and `reclaimTombstonedMemory` moved here from `platform/lib/questions/memoryContainment.ts`
 * unchanged but for that ask: reusing the address of a soft-deleted memory is `core`'s own operation on its own rows.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { coreNeeds } from '../needs.js';

/**
 * The operation each memory-removal door names when it asks (#6267). A holding module renders it inside its refusal
 * (`platform`: `Removing this memory (<operation>) is refused: ...`), so each is a complete clause that ends on its
 * verb, never on a dangling noun or preposition, and names no protected data. Every production call of the two asks
 * below names its operation from here; `src/composition/test/questionContainedOps6267.test.ts` scans for a new door.
 */
export const MEMORY_REMOVAL_OPS = {
  /** `deleteMemory` (`memoryDelete.ts`). */
  deleteMemory: 'the corpus is deleted',
  /** Erasing a person cascades through the memories they own (`erasePersonMemories.ts`). */
  erasePerson: 'the owning account is erased',
  /** The source memory of `mergeMemories` is removed. */
  mergeSource: 'the source corpus is merged',
  /** A soft-deleted memory's address is reused (`reclaimTombstonedMemory` below). */
  reclaimTombstone: 'the deleted corpus address is reclaimed',
  /** `deleteAgent` removes the Agent's system memory. */
  deleteAgent: 'the agent and its system memory are deleted',
  /** An App URN is reclaimed over its soft-deleted memories (`resolvers.mutation.app.ts`, both doors). */
  reclaimAppUrn: 'the App URN is reclaimed',
  /** A handle rename reclaims soft-deleted memories at the new address (`ownerUrnRename.ts`). */
  renameHandle: 'a deleted corpus is reclaimed during handle renaming',
} as const;

/**
 * Ask the module above whether this memory may be removed. The caller holds the memory row `FOR UPDATE`, which
 * excludes concurrent node inserts into it.
 *
 * @throws the refusal of the module that holds the memory, as that module raised it; `NeedsUnfilledError` when the
 *   composition filled nothing (the slot is required: no answer is never "nothing holds it").
 */
export async function assertMemoryMayBeRemoved(tx: Prisma.TransactionClient, memoryId: string, op: string): Promise<void> {
  await coreNeeds.use('beforeMemoryRemoved')(tx, { memoryId, op });
}

/** Lock every memory in stable order, and ask for each, before a parent's cascade can remove it. */
export async function assertMemoriesMayBeRemoved(
  tx: Prisma.TransactionClient, memoryIds: readonly string[], op: string,
): Promise<void> {
  for (const id of [...new Set(memoryIds)].sort()) {
    await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
    await assertMemoryMayBeRemoved(tx, id, op);
  }
}

export function tombstoneReclaimableBy(
  tombstone: { userId: string | null }, callerUserId: string | null | undefined,
): boolean {
  return tombstone.userId === null || tombstone.userId === callerUserId;
}

/** Lock and recheck a tombstone; the ask of the modules above stays unconditional and fail-closed. */
export async function reclaimTombstonedMemory(
  tx: Prisma.TransactionClient, memoryId: string, reclaimers: ReadonlyArray<string | null | undefined>,
): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ deleted_at: Date | null; user_id: string | null }>>`
    SELECT deleted_at, user_id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
  if (!row || row.deleted_at === null) return false;
  if (row.user_id !== null && !reclaimers.includes(row.user_id)) return false;
  await assertMemoryMayBeRemoved(tx, memoryId, MEMORY_REMOVAL_OPS.reclaimTombstone);
  await tx.memory.delete({ where: { id: memoryId } });
  return true;
}
