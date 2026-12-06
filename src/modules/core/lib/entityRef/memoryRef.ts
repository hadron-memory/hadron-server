/**
 * resolveMemoryRef — convert an inbound entity-reference string
 * (ID, bare URN, or prefixed URN) to a definite memory ID.
 *
 * Spec: 007-entity-id-or-urn / contracts/resolution-helpers.md.
 *
 * Six input forms all resolve to the same row:
 *   - "abc123…"                             (raw 32-hex-char ID)
 *   - "org-foo:family-recipes"              (bare URN, DB form)
 *   - "hrn:memory:org-foo::family-recipes"  (canonical fully qualified URN)
 *   - "urn:memory:org-foo::family-recipes"  (legacy fully qualified URN)
 *   - "hrn:memory:org-foo:family-recipes"   (like canonical fully qualified URN, but missing the double colon)
 *   - "urn:memory:org-foo:family-recipes"   (legacy fully qualified URN)
 *
 * Soft-deleted memories return MemoryNotFoundError by default, matching
 * the existing convention. Pass `{ includeDeleted: true }` when the
 * caller needs to operate on a row regardless of `deletedAt` (e.g.,
 * `deleteMemory` re-deletes for FR-014 idempotency).
 */

import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { isId as isIdFunc } from '../../../../shared/lib/entityRef/shape.js';
import { parseUrnInput, assertFullyQualifiedUrn, normalizeUrnForLookup, legacyMemoryUrnToCanonical, UrnNotQualifiedError } from '../../../../shared/lib/urn.js';
import { MemoryNotFoundError } from '../asset/gate.js';
import { AmbiguousLegacyUrnError } from '../../../../shared/lib/entityRef/errors.js';
import { refHasUnstorableChars } from '../../../../shared/lib/entityRef/refNamesNothing.js';
import { resolveLegacyAlias } from '../../../../shared/lib/entityRef/legacyAlias.js';
import { findLiveUrnAliasTargets, dedupeById } from '../urnAlias.js';

type WhereClause = {
  id: string;
  urn?: undefined;
  deletedAt?: null;
} | {
  urn: string;
  id?: undefined;
  deletedAt?: null;
}

export async function resolveMemoryRef(
  db: Pick<PrismaClient, 'memory' | 'urnAlias'>,
  ref: string,
  options?: { includeDeleted?: boolean },
): Promise<{ id: string }> {
  // #2975 §10 / Baylor P2 on #4948 (the memory arm, for the doors that fold memory refs):
  // an unstorable code point is a DRIVER fault past the grammar, not a miss — reject it first.
  if (refHasUnstorableChars(ref)) throw new UrnNotQualifiedError(ref, undefined, 'memory');
  const isId = isIdFunc(ref);
  if (!isId) {
    // Non-ID inputs MUST be fully-qualified URNs (spec 022).
    assertFullyQualifiedUrn(ref, 'memory');
  }
  // ID inputs look up by PK directly. For a URN, strip any `hrn/urn:<type>:`
  // prefix (parseUrnInput) and collapse canonical `::` hierarchy separators to
  // legacy `:` (normalizeUrnForLookup) so the DB lookup matches
  // pre-spec-021-migrated rows. Normalization is a no-op on an ID (no colons to
  // collapse), so the ID path skips it entirely.
  const lookupUrn = isId ? null : normalizeUrnForLookup(parseUrnInput(ref).value);
  const where: WhereClause = lookupUrn === null ? { id: ref } : { urn: lookupUrn };
  // findFirst (not findUnique) so the soft-delete exclusion can live in the
  // query: the `{ id }` / `{ urn }` selector is still unique-backed, and
  // `deletedAt: null` filters out soft-deleted rows UNLESS the caller opts in.
  const deletedFilter = options?.includeDeleted ? {} : { deletedAt: null as null };
  if (!options?.includeDeleted) {
    where.deletedAt = null;
  }
  let memory = await db.memory.findFirst({
    where,
    select: { id: true },
  });
  // A few stored rows still carry the canonical `org::memory` spelling.
  // The flat lookup remains first for existing v2 rows; if it misses, try
  // the canonical storage spelling before consulting historical aliases.
  if (!memory && lookupUrn !== null) {
    memory = await db.memory.findFirst({
      where: { urn: legacyMemoryUrnToCanonical(lookupUrn), ...deletedFilter },
      select: { id: true },
    });
  }
  if (memory) {
    return { id: memory.id };
  }
  // #697 stored-alias-map fallback: a URN that missed the primary `urn` lookup
  // may be a LEGACY reference to a row since migrated to v2 — redirect via
  // `legacyUrn`. Inert until the migration populates it (ID inputs skip this).
  if (lookupUrn !== null) {
    // #1079 rename map read ALONGSIDE the #697 column, deduplicated by id:
    // the migration backfilled one from the other, so a bare concat would hand
    // the same row to the ambiguity check twice and refuse a URN that resolves
    // to exactly one memory.
    // This is the arm that keeps published NODE urns alive across a memory
    // rename: a node URN carries its memory's slug and resolves through here.
    const live = (ids: string[]) =>
      db.memory.findMany({
        where: { id: { in: ids }, ...deletedFilter },
        select: { id: true },
      });
    // #5779 (cor:urn:030:02): every live claimant, not the first two. A read door folds the ambiguity into its
    // missing answer only when the caller can read NONE of them, so a fold that saw two unreadable claimants and
    // missed a readable third would answer not-found where the rule says ambiguous.
    const [legacyRows, aliasRows] = await Promise.all([
      db.memory.findMany({
        where: { legacyUrn: lookupUrn, ...deletedFilter },
        select: { id: true },
        orderBy: { id: 'asc' }, // a fixed claimant order, as the alias walk's, so the fold's pins are deterministic
      }),
      findLiveUrnAliasTargets(db, 'MEMORY', lookupUrn, live, { all: true }),
    ]);
    const claimants = dedupeById(legacyRows, aliasRows);
    try {
      const aliased = resolveLegacyAlias(ref, claimants);
      if (aliased) return aliased;
    } catch (e) {
      if (e instanceof AmbiguousLegacyUrnError) e.candidateMemoryIds = claimants.map((c) => c.id);
      throw e;
    }
  }
  throw new MemoryNotFoundError(ref);
}

/**
 * #5779 (cor:urn:030:02, cor:api:140:03): the shared read-side fold for an ambiguous memory reference.
 *
 * Resolves `ref` as {@link resolveMemoryRef} does. When the reference is ambiguous and the caller can read NONE of
 * its live claimants, it throws {@link MemoryNotFoundError} instead, so the door answers exactly as for a missing
 * memory (its own missing form: `MEMORY_NOT_FOUND`, `null`, an empty page). When the caller can read ANY claimant
 * (the mixed case included), the ambiguity refusal stands unchanged: same code, same shape, no claimant id or
 * count, and never a silent resolve to the readable one (ruling 0221).
 *
 * `canReadMemoryId` MUST be the predicate the door applies to a single resolved memory, so the fold judges
 * readability under exactly the door's own gate. Claimants are counted after liveness and before visibility.
 * Every other outcome (a malformed ref, a database fault) propagates untouched. Write doors keep their own
 * refusals and do not call this.
 */
export async function resolveReadableMemoryRef(
  db: Pick<PrismaClient, 'memory' | 'urnAlias'>,
  ref: string,
  canReadMemoryId: (memoryId: string) => Promise<boolean>,
  options?: { includeDeleted?: boolean },
): Promise<{ id: string }> {
  try {
    return await resolveMemoryRef(db, ref, options);
  } catch (e) {
    if (await isConcealedMemoryRefAmbiguity(e, canReadMemoryId)) throw new MemoryNotFoundError(ref);
    throw e;
  }
}

/**
 * #5779: true when `error` is a memory-reference ambiguity none of whose claimants `canReadMemoryId` admits.
 * The judgment `resolveReadableMemoryRef` makes, for a door that must catch the ambiguity itself.
 */
export async function isConcealedMemoryRefAmbiguity(
  error: unknown,
  canReadMemoryId: (memoryId: string) => Promise<boolean>,
): Promise<boolean> {
  if (!(error instanceof AmbiguousLegacyUrnError) || !error.candidateMemoryIds) return false;
  for (const memoryId of error.candidateMemoryIds) {
    if (await canReadMemoryId(memoryId)) return false;
  }
  return true;
}
