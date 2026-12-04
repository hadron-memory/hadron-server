import { Prisma } from '../../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';
import { isDeadlock } from '../../../shared/lib/serializableRetry.js';

/**
 * #1753 — Postgres picked this transaction as a deadlock victim (SQLSTATE
 * 40P01). Raw `SELECT … FOR UPDATE/SHARE` statements surface it as Prisma
 * P2010 with `meta.code`, a model operation as P2034.
 *
 * #5855: a deadlock raised inside a TYPED query (an update whose root-page trigger's `UPDATE memories` waits) arrives as
 * `PrismaClientUnknownRequestError`, neither P2010 nor P2034. The P2010 and typed-query forms are judged by the one shared
 * {@link isDeadlock} (#5798), never a second string match; P2034 stays matched here only, because this predicate MAPS a
 * conflict to a typed refusal, where `isDeadlock` RETRIES and so must not take P2034's write conflicts.
 */
export function isDeadlockVictim(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2034') return true;
  return isDeadlock(e);
}

/**
 * Runs a memory-writing transaction and reports a deadlock victim as the
 * documented, retryable MEMORY_WRITE_CONFLICT instead of a raw 40P01 / 500.
 * The lock order (memory, then node) is what prevents the known cycle with
 * promotion; this is the net under any ordering we have not found.
 */
export async function mapDeadlockToWriteConflict<T>(memoryId: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (isDeadlockVictim(e)) {
      throw new GraphQLError('Memory write conflicted with a concurrent operation; retry.', {
        extensions: { code: 'MEMORY_WRITE_CONFLICT', memoryId },
      });
    }
    throw e;
  }
}
