/**
 * A set of transaction-scoped advisory locks, taken in the one global order (#1187, #1214, #6153).
 *
 * This is the general idea, with no module's words in it: a caller names two-part keys `(domain, key)`, and the whole
 * set is locked in the order of the RESOLVED PostgreSQL key pairs. Each module that locks gives the two parts its own
 * meaning: `core` locks `(memory id, loc)` (`core/lib/nodeSubtreeLock.ts`, `acquireLockSet`), `auth` locks
 * `(owner-limit:<owner>, <limit key>)` (`auth/lib/ownerLimits/gate.ts`). They share one two-argument advisory space on
 * purpose, so their sets are ordered against each other by the same rule; a module keeps its keys apart from another's
 * by its domain text, and a hash collision between two domains only delays.
 *
 * **The rule: a call site that needs more than one key declares them all in ONE call, before doing anything else.**
 * Taking a key again later in the same transaction is free, because `pg_advisory_xact_lock` is RE-ENTRANT within a
 * transaction (measured, not assumed: three acquisitions of one key in one transaction succeed, and the lock is
 * released once at transaction end regardless).
 *
 * The locks release when the holding transaction ends and take no row locks. The holding transaction must run at
 * READ COMMITTED when a read after the lock must see what the previous holder committed.
 */
import type { Prisma } from '../../generated/prisma/index.js';

/** One advisory key: two texts, each hashed with `hashtext` into one half of PostgreSQL's two-argument key. */
export interface AdvisoryKey {
  domain: string;
  key: string;
}

/**
 * Acquire a caller's COMPLETE advisory key set, deduped and in the one global order.
 *
 * Input-space ordering cannot give that order: `hashtext` collisions can invert it (a collision X=Y against an
 * intervening Z, #1214). So the set is resolved to its signed key pairs in one round trip and locked in the order
 * of those pairs, one awaited statement per distinct pair.
 */
export async function acquireAdvisoryKeySet(tx: Prisma.TransactionClient, keys: readonly AdvisoryKey[]): Promise<void> {
  const seen = new Set<string>();
  const unique: AdvisoryKey[] = [];
  for (const k of keys) {
    // `\0` as the separator, written as the ESCAPE and not the raw byte: a NUL
    // cannot occur in either text, so the composite key is unambiguous
    // where a `:` or a space would not be — but a literal NUL in a source file
    // makes grep skip the whole file, which `noLiteralNulBytes.test.ts` fails on.
    const id = `${k.domain}\0${k.key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push({ domain: k.domain, key: k.key });
  }
  if (unique.length === 0) return;
  if (unique.length === 1) {
    // Preserve the single-key path: no resolution round trip is needed.
    const k = unique[0];
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${k.domain}), hashtext(${k.key}))`;
    return;
  }
  // #1214: resolve the COMPLETE set in one round trip. Input-space ordering
  // cannot prevent a collision X=Y from inverting against an intervening Z.
  const resolved = await tx.$queryRaw<Array<{ h1: number; h2: number }>>`
    SELECT hashtext(k.domain) AS h1, hashtext(k.key) AS h2
    FROM jsonb_to_recordset(${JSON.stringify(unique)}::jsonb) AS k(domain text, key text)`;
  const actual = new Map(resolved.map((k) => [`${k.h1},${k.h2}`, k]));
  const ordered = [...actual.values()].sort((a, b) => a.h1 - b.h1 || a.h2 - b.h2);
  // One AWAITED statement per distinct pair. An ORDER BY beside the lock
  // function does not constrain its evaluation order, nor does Promise.all.
  for (const k of ordered) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${k.h1}::int, ${k.h2}::int)`;
  }
}
