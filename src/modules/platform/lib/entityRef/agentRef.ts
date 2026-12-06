/**
 * resolveAgentRef — convert an entity-reference string to a
 * definite agent ID. See `memoryRef.ts` for the convention.
 *
 * Agents are URN-primary in practice today; ID-acceptance exists
 * for uniformity with the convention.
 */

import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { isId as isIdFunc } from '../../../../shared/lib/entityRef/shape.js';
import { parseUrnInput, assertFullyQualifiedUrn, normalizeUrnForLookup, UrnNotQualifiedError } from '../../../../shared/lib/urn.js';
import { AgentNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { refHasUnstorableChars } from '../../../../shared/lib/entityRef/refNamesNothing.js';
import { resolveLegacyAlias } from '../../../../shared/lib/entityRef/legacyAlias.js';
import { findLiveUrnAliasTargets, dedupeById } from '../../../core/lib/urnAlias.js';

export async function resolveAgentRef(
  db: Pick<PrismaClient, 'agent' | 'urnAlias'>,
  ref: string,
  options?: { includeDeleted?: boolean },
): Promise<{ id: string }> {
  // #2975 §10 / Baylor P2 on #4893 (the resolvers the #4893 doors fold): a NUL or lone
  // surrogate passes the urn grammar but no stored URN can contain it — Postgres rejects it
  // as a query parameter, a DRIVER fault a fold catch would misread. It names nothing.
  if (refHasUnstorableChars(ref)) throw new UrnNotQualifiedError(ref, undefined, 'agent');
  const isId = isIdFunc(ref);
  if (!isId) {
    // Non-ID inputs MUST be fully-qualified URNs (spec 022).
    assertFullyQualifiedUrn(ref, 'agent');
  }
  // ID → PK lookup; URN → normalized (prefix stripped, `::` collapsed to `:`).
  // Normalization is a no-op on an ID, so the ID path skips it.
  const lookupUrn = isId ? null : normalizeUrnForLookup(parseUrnInput(ref).value);
  const where = lookupUrn === null ? { id: ref } : { urn: lookupUrn };
  // findFirst + `deletedAt: null` so the soft-delete exclusion lives in the
  // query (the `{ id }` / `{ urn }` selector is still unique-backed). Excluded
  // by default; `{ includeDeleted: true }` opts in (matches memoryRef).
  const deletedFilter = options?.includeDeleted ? {} : { deletedAt: null as null };
  const agent = await db.agent.findFirst({
    where: { ...where, ...deletedFilter },
    select: { id: true },
  });
  if (agent) {
    return { id: agent.id };
  }
  // #697 stored-alias-map fallback — see memoryRef. Inert until migration.
  if (lookupUrn !== null) {
    // #1079 rename map read ALONGSIDE the #697 column, deduplicated by id:
    // the migration backfilled one from the other, so a bare concat would hand
    // the same row to the ambiguity check twice and refuse a URN that resolves
    // to exactly one agent.
    const live = (ids: string[]) =>
      db.agent.findMany({
        where: { id: { in: ids }, ...deletedFilter },
        select: { id: true },
      });
    const [legacyRows, aliasRows] = await Promise.all([
      db.agent.findMany({
        where: { legacyUrn: lookupUrn, ...deletedFilter },
        select: { id: true },
        take: 2,
      }),
      findLiveUrnAliasTargets(db, 'AGENT', lookupUrn, live),
    ]);
    const aliased = resolveLegacyAlias(ref, dedupeById(legacyRows, aliasRows));
    if (aliased) return aliased;
  }
  throw new AgentNotFoundError(ref);
}
