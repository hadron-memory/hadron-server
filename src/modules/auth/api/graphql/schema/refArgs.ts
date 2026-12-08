/**
 * #6153 (slice T of the `auth` pilot): the ref-argument resolvers of `auth`'s own entities, a user and an
 * organization. Moved verbatim from `core/api/graphql/schema/resolvers.helpers.ts`, which re-exports them for its
 * existing importers. The memory forms stay in `core`.
 *
 * A genuine miss here is a user or an organization that does not exist: the two resolvers below throw no other
 * `*NotFoundError` (`lib/entityRef/userRef.ts`, `lib/entityRef/orgRef.ts`).
 */
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import { refArgResolvers } from '../../../../../shared/api/graphql/refArg.js';
import { OrganizationNotFoundError, UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveOrgRef } from '../../../lib/entityRef/orgRef.js';
import { resolveUserRefOrEmail } from '../../../lib/entityRef/userRef.js';

const { resolveRefArg, resolveRequiredRefArg } = refArgResolvers(
  (e) => e instanceof UserNotFoundError || e instanceof OrganizationNotFoundError,
);

/** #764 — per-entity `resolveRefArg` wrappers (label = the ref arg's name). */
export const resolveUserRefArg = (
  db: PrismaClient,
  a: { ref?: string | null; id?: string | null },
): Promise<string> =>
  resolveRefArg(db, (d, ref) => resolveUserRefOrEmail(d, ref), { ...a, label: 'user' });
export const resolveOrgRefArg = (
  db: PrismaClient,
  a: { ref?: string | null; id?: string | null },
): Promise<string> =>
  resolveRefArg(db, (d, ref) => resolveOrgRef(d, ref), { ...a, label: 'org' });
/**
 * #4142 (S6 chunk F) — per-entity collapsed single-ref wrappers: the nine
 * mutations whose deprecated `…Id` aliases dropped. Same resolution and same
 * typed miss as the paired form; only the blank-ref refusal text differs
 * (no alias left to name).
 */
export const resolveRequiredUserRef = (
  db: PrismaClient,
  ref?: string | null,
): Promise<string> =>
  resolveRequiredRefArg(db, (d, r) => resolveUserRefOrEmail(d, r), { ref, label: 'user' });
export const resolveRequiredOrgRef = (
  db: PrismaClient,
  ref?: string | null,
): Promise<string> =>
  resolveRequiredRefArg(db, (d, r) => resolveOrgRef(d, r), { ref, label: 'org' });
