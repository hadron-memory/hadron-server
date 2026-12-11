/**
 * Giving a memory a Git mirror, or encrypting it: the moment `core` asks the modules above (#6153).
 *
 * The two doors that make that change and asked `platform` directly before (`updateMemory` when it sets a Git source,
 * `encryptMemory` on a first encryption) call the ask here, inside their transaction, under the memory row's lock.
 * What is asked is `core`'s required slot `beforeMemoryReconfigured` (`../needs.ts`, where the filler's contract is);
 * `platform` fills it for a memory that contains a question log.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { coreNeeds, type MemoryReconfiguration } from '../needs.js';

/**
 * Ask the module above whether this memory may take `change`. The caller holds the memory row `FOR UPDATE` and passes
 * its transaction.
 *
 * @throws the refusal of the module that holds the memory, as that module raised it; `NeedsUnfilledError` when the
 *   composition filled nothing (the slot is required: no answer is never "nothing holds it").
 */
export async function assertMemoryMayBeReconfigured(
  tx: Prisma.TransactionClient, memoryId: string, change: MemoryReconfiguration['change'],
): Promise<void> {
  await coreNeeds.use('beforeMemoryReconfigured')(tx, { memoryId, change });
}
