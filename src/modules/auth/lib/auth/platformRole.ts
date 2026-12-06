/**
 * #6153 (slice T of the `auth` pilot): the platform-role predicates. They read only the caller's own roles and
 * principal, which are `auth`'s, so they live here. Moved verbatim from
 * `core/api/graphql/schema/resolvers.helpers.ts`, which re-exports them for its existing importers.
 */
import type { AuthContext } from '../../middleware/auth.js';
import { authorizationDenied } from './authorizationDenied.js';
import { ROLE_ORDER } from './orgRole.js';
import { isRunPrincipal } from './runPrincipal.js';

export function requireRole(ctx: Pick<AuthContext, 'roles'>, required: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER') {
  const highest = ctx.roles ? Math.max(...ctx.roles.map((r) => ROLE_ORDER[r] ?? -1)) : -1;
  if (highest < ROLE_ORDER[required]) throw authorizationDenied();
}

// ── 036-ai-service-config helpers ──────────────────────────────────────

export function isPlatformAdmin(ctx: Pick<AuthContext, 'roles'>): boolean {
  return !!(ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER'));
}

/**
 * May this caller write the credit ledger (`grantCredits`, `adjustCredits`)? A platform ADMIN or OWNER, or a user
 * holding the BILLING platform role (#5012, Billing A5; hrn:node:hadronmemory.com:specs:cor:api:010:01, Proposed
 * line). BILLING admits these two writes and nothing else: it is not in `ROLE_ORDER` (so it fails every
 * `requireRole` / `requireOrgRole` threshold) and `isPlatformAdmin` does not name it.
 *
 * The BILLING branch needs an ordinary user principal ({@link holdsBillingRole}). Use it on those two mutations only;
 * every other admin surface keeps `isPlatformAdmin` (the owner-limit calls use {@link mayAdministerOwnerLimits}).
 */
export function mayWriteLedger(ctx: BillingRoleCaller): boolean {
  return isPlatformAdmin(ctx) || holdsBillingRole(ctx);
}

/** The fields the BILLING predicates read. */
type BillingRoleCaller = Pick<AuthContext, 'roles' | 'userId' | 'impersonation' | 'appId' | 'appKeyId' | 'clientId'>;

/**
 * Does this caller hold the BILLING platform role in its own session? An ordinary user principal only: never an
 * impersonated session (whose roles are the target's, and are `[]` by construction anyway) and never an App key or
 * an App's own principal (which carry no platform roles). The one definition both BILLING surfaces share.
 */
export function holdsBillingRole(ctx: BillingRoleCaller): boolean {
  if (!ctx.userId || ctx.impersonation || ctx.appId || ctx.appKeyId) return false;
  return ctx.roles?.includes('BILLING') === true;
}

/**
 * May this caller read any owner's limits, and set and clear them (`ownerLimits`, `setOwnerLimits`,
 * `clearOwnerLimits`)? A platform ADMIN or OWNER, or the BILLING role in its own session and not as a run acting for
 * its user (#5114, Billing A7e; hrn:node:hadronmemory.com:specs:cor:acl:150:06, Proposed, which this builds before
 * Holger confirms the read; the writes are also in the role's own line, hrn:node:hadronmemory.com:specs:cor:api:010:01).
 * 150:06 What Stays Fixed: an impersonated session and an App key never read a person's limits or write any.
 */
export function mayAdministerOwnerLimits(ctx: BillingRoleCaller): boolean {
  return isPlatformAdmin(ctx) || (holdsBillingRole(ctx) && !isRunPrincipal(ctx));
}
