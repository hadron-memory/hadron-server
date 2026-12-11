/**
 * Memory removal and tombstone reclaim keep question logs, independent of retired node minting; and a memory that holds
 * a question log is never git-mirrored or encrypted.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { MemoryReconfiguration, MemoryRemoval } from '../../../core/needs.js';
import { questionContainedError, questionError, memoryHoldsQuestionLog, memoryHoldsQuestions } from './index.js';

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

/**
 * `platform`'s filler of `core`'s slot `beforeMemoryReconfigured` (#6153; `core/needs.ts` has the contract): a memory
 * that holds a question log is never git-mirrored (#1641 §3.2: a mirror could forge questions) and never encrypted
 * (§5.4: a question is verified by re-rendering its plaintext). The refusals are the ones `updateMemory` and
 * `encryptMemory` raised themselves before, word for word. Takes no lock and writes nothing.
 */
export const questionLogBeforeMemoryReconfigured = async (
  tx: Prisma.TransactionClient, { memoryId, change }: MemoryReconfiguration,
): Promise<void> => {
  if (!(await memoryHoldsQuestionLog(tx, memoryId))) return;
  if (change === 'git-mirror') {
    throw questionError('QUESTION_LOG_MIRRORED', 'This memory holds a question log, so it cannot be git-mirrored.', { memoryId });
  }
  throw questionError('QUESTION_LOG_ENCRYPTED', 'This memory holds a question log, so it cannot be encrypted.', { memoryId });
};
