/** Memory removal and tombstone reclaim keep question logs, independent of retired node minting. */
import type { Prisma } from '../../../../generated/prisma/index.js';
import { questionContainedError, memoryHoldsQuestions } from './index.js';

/** Caller holds the memory row FOR UPDATE, excluding concurrent node inserts. */
export async function assertNoQuestionMemoryRemoval(
  tx: Prisma.TransactionClient, memoryId: string, op: string,
  _opts?: { includeTombstones: boolean; remedy?: string },
): Promise<void> {
  if (await memoryHoldsQuestions(tx, memoryId)) throw questionContainedError(`Removing this memory (${op})`);
}

export function tombstoneReclaimableBy(
  tombstone: { userId: string | null }, callerUserId: string | null | undefined,
): boolean {
  return tombstone.userId === null || tombstone.userId === callerUserId;
}

/** Lock and recheck a tombstone; question containment stays unconditional and fail-closed. */
export async function reclaimTombstonedMemory(
  tx: Prisma.TransactionClient, memoryId: string, reclaimers: ReadonlyArray<string | null | undefined>,
): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ deleted_at: Date | null; user_id: string | null }>>`
    SELECT deleted_at, user_id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
  if (!row || row.deleted_at === null) return false;
  if (row.user_id !== null && !reclaimers.includes(row.user_id)) return false;
  await assertNoQuestionMemoryRemoval(tx, memoryId, 'reclaim the address of the deleted corpus holding');
  await tx.memory.delete({ where: { id: memoryId } });
  return true;
}

/** Lock every memory in stable order before a parent cascade can remove it. */
export async function assertNoQuestionMemoryCascade(
  tx: Prisma.TransactionClient, memoryIds: readonly string[], op: string, _remedy?: string,
): Promise<void> {
  for (const id of [...new Set(memoryIds)].sort()) {
    await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
    await assertNoQuestionMemoryRemoval(tx, id, op);
  }
}
