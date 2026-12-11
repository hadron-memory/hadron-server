/**
 * #5815 (cor:agt:070:07: "every call counts as a use: reads included, and calls the platform refuses"): the use record of the
 * signing doors (`resolvers.signing.ts`, `resolvers.grantSigning.ts`). One row per call, from the context's OUTER client (never
 * a transaction of the call), after the call returns or is refused: a WRITE door records `signing` (admitted: no count;
 * refused: the door's own code), a READ door records `read` with the rows it answered (an absent answer is 0). A key that
 * never held `host:operate` records nothing (`recordedKeyCall`, `team`'s filler of `core`'s slot `recordedCall`), and a person or any other caller is not recorded at all.
 *
 * A FIELD of a signing object (`signatureStatus`, `signingRequests`, `nodeUrn`, `signature`) is part of the operation that
 * selected it, not a call of its own: it runs outside its parent's async context, so `recordedKeyCall`'s nested
 * suppression cannot see it, and recording it per parent would write one row per parent per field (a 50-node page selecting
 * `signatureStatus` would write 50). So an operation (the request context) records AT MOST ONE row for its signing fields,
 * and none when a signing door of the same operation already recorded the call. That row stands for the OPERATION, so it carries
 * NO count (a field's own row count is one parent's, not the operation's, and which field runs first is not stable). Whether a
 * nested read is a use of its own is the open question of hadron-server#5989 (held on Holger's ruling); this is the interim,
 * one row per operation. It assumes one context object per operation (the server builds a fresh one per request): a context
 * shared by several operations (an HTTP batch) records the first of them only.
 */
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import { appKeyCaller } from '../../../../auth/lib/auth/appKeyCaller.js';
import { countListOrOne, recordedCallByKey } from '../../../lib/keyCallUse.js';
import type { Context } from './resolvers.helpers.js';

/** The operations (request contexts) that already recorded a signing call or a signing field read. */
const recordedInOperation = new WeakSet<object>();

/** A signing WRITE door: the call is a `signing` use, admitted (count null) or refused (its code). */
export function signingWriteCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  if (!key) return fn();
  recordedInOperation.add(ctx);
  return recordedCallByKey(ctx.db as PrismaClient, key, 'signing', fn, () => null);
}

/** A signing READ door (a Query field): the call is a `read` use whose count is the rows it answered. */
export function signingReadCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  if (!key) return fn();
  recordedInOperation.add(ctx);
  return recordedCallByKey(ctx.db as PrismaClient, key, 'read', fn, countListOrOne);
}

/** A FIELD of a signing object: recorded once per operation with a null count, and not at all when a signing door of it already recorded. */
export function signingFieldReadCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  if (!key || recordedInOperation.has(ctx)) return fn();
  recordedInOperation.add(ctx);
  return recordedCallByKey(ctx.db as PrismaClient, key, 'read', fn, () => null);
}
