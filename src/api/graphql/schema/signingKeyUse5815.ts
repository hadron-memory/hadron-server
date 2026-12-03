/**
 * #5815 (cor:agt:070:07: "every call counts as a use: reads included, and calls the platform refuses"): the use record of the
 * signing doors (`resolvers.signing.ts`, `resolvers.grantSigning.ts`). One row per call, from the context's OUTER client (never
 * a transaction of the call), after the call returns or is refused: a WRITE door records `signing` (admitted: no count;
 * refused: the door's own code), a READ door records `read` with the rows it answered (an absent answer is 0). A key that
 * never held `host:operate` records nothing (`recordedKeyCall`), and a person or any other caller is not recorded at all.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { appKeyCaller } from '../../../lib/appKeyScopes/scopes.js';
import { recordedKeyCall, useCountOf } from '../../../lib/hostOperations/hostKey.js';
import type { Context } from './resolvers.helpers.js';

/** A signing WRITE door: the call is a `signing` use, admitted (count null) or refused (its code). */
export function signingWriteCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  return key ? recordedKeyCall(ctx.db as PrismaClient, key, 'signing', fn, () => null) : fn();
}

/** A signing READ door: the call is a `read` use whose count is the rows it answered. */
export function signingReadCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  return key ? recordedKeyCall(ctx.db as PrismaClient, key, 'read', fn, useCountOf) : fn();
}
