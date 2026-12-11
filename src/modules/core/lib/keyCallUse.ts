/**
 * An App key alone calls one of `core`'s doors: the call is a use of the key, recorded apart from the call (#6153).
 *
 * `core`'s doors that record such a use (`recordedKeyRead` in `api/graphql/schema/resolvers.helpers.ts`, the signing
 * doors in `signingKeyUse5815.ts`) called `team`'s `recordedKeyCall` directly before. Now they hand the call to
 * {@link recordedCallByKey}, which hands it to `core`'s slot `recordedCall` (`../needs.ts`, where the filler's contract
 * is); `team` fills it with the same `recordedKeyCall`. With no filler the call just runs.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import type { AppKeyCaller } from '../../auth/lib/auth/appKeyCaller.js';
import { coreNeeds, type KeyCallUse } from '../needs.js';

/**
 * Run `call` for `caller` through the slot and answer exactly what the filler answers: the filler's own promise, with
 * no wait and no error handling added here.
 */
export function recordedCallByKey<T>(
  db: PrismaClient,
  caller: AppKeyCaller,
  use: KeyCallUse,
  call: () => Promise<T>,
  countOf: ((answer: T) => number | null) | null,
): Promise<T> {
  return coreNeeds.use('recordedCall')(db, caller, use, call, countOf);
}

/**
 * #5988 (cor:agt:070:07): the count for a use record of how many rows an answer that is a LIST or ONE OBJECT carries
 * (the `HostKeyUse.count` SDL description): an absent answer is 0, a list its length, anything else one object. It never
 * looks inside an object: a door whose answer is a page or holds several lists passes its own counter, because only
 * the door knows which of its fields are the rows. #6153: moved down from `team/lib/hostOperations/hostKey.ts`, which
 * re-exports it.
 */
export function countListOrOne(answer: unknown): number {
  if (answer === null || answer === undefined) return 0;
  if (Array.isArray(answer)) return answer.length;
  return 1;
}
