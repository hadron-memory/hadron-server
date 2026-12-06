/**
 * #6153 (slice T of the `auth` pilot): the request context `auth` reads.
 *
 * `auth` may not import the request context `core` declares (`Context` in
 * `core/api/graphql/schema/resolvers.helpers.ts`): a type follows the same rule as a value, and never comes from a
 * module above (design decision P5). So `auth` declares the part it reads: who the caller is ({@link AuthContext}),
 * what the request's own credential came to, and the database client. `core`'s `Context` extends this type and adds
 * its request memos, so a caller that holds the larger context passes it to any function that takes this one.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthContext, CredentialStatus } from '../../middleware/auth.js';

export interface AuthRequest extends AuthContext {
  /**
   * #3532 (cor:aut:010:05): what this request's own credential came to, set ONLY by the /graphql context builder.
   * Read by `Query.authenticationStatus` alone; absent everywhere else (MCP, tests, internal callers).
   */
  credentialStatus?: CredentialStatus;
  db: PrismaClient;
}

/**
 * A copy of the context with EVERY request memo removed (each `*Cache` key), so
 * a gate asked on it reflects the database as it is now rather than replaying
 * an answer memoized earlier in the request. Stripping by suffix keeps a memo
 * added later from quietly re-staling the callers (#1360 review, round 4).
 *
 * Pass `db` — the interactive transaction's client — when the gate runs INSIDE
 * a transaction. Asked on `ctx.db` it needs a second pool connection while the
 * transaction holds one, so N concurrent writers queued on one row lock can
 * hold every connection and starve the lock holder until the transaction
 * timeout (#1360 review: 8 concurrent rule updates did exactly that).
 *
 * Generic over the context it is given, so a caller that holds a larger context (`core`'s `Context`) gets that
 * type back.
 */
export function withoutRequestCaches<C extends AuthRequest>(ctx: C, db?: Prisma.TransactionClient): C {
  const fresh = Object.fromEntries(Object.entries(ctx).filter(([k]) => !k.endsWith('Cache'))) as C;
  return db ? { ...fresh, db: db as PrismaClient } : fresh;
}
