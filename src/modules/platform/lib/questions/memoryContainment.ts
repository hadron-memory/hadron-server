/** Memory removal and tombstone reclaim keep question logs, independent of retired node minting. */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { MemoryRemoval } from '../../../core/needs.js';
import { questionContainedError, memoryHoldsQuestions } from './index.js';

/** Caller holds the memory row FOR UPDATE, excluding concurrent node inserts. */
export async function assertNoQuestionMemoryRemoval(
  tx: Prisma.TransactionClient, memoryId: string, op: string,
): Promise<void> {
  if (await memoryHoldsQuestions(tx, memoryId)) throw questionContainedError(`Removing this memory (${op})`);
}

/**
 * `platform`'s filler of `core`'s slot `beforeMemoryRemoved` (#6153; `core/needs.ts` has the contract): a memory that
 * contains a question is held. Every door that removes a memory asks through `core/lib/memoryRemoval.ts`, so this is
 * the one place the rule is applied. Takes no lock and writes nothing.
 */
export const questionsBeforeMemoryRemoved = (tx: Prisma.TransactionClient, { memoryId, op }: MemoryRemoval): Promise<void> =>
  assertNoQuestionMemoryRemoval(tx, memoryId, op);
