/**
 * The BILLING platform role's two refusals (#5012, Billing A5).
 *
 * BILLING is a platform role for a payment service: it may write credit grants and adjustments (`mayWriteLedger` in
 * `resolvers.helpers.ts`), and read, set and clear any owner's limits (`ownerLimits`, `setOwnerLimits`,
 * `clearOwnerLimits`; `mayAdministerOwnerLimits`, #5114, hrn:node:hadronmemory.com:specs:cor:acl:150:06), and nothing
 * else. It is never an organization member's, a memory subscription's or an
 * invitation's role, and never combined with another platform role on one user, because the role exists to bound
 * what a leaked key of that user can reach (gate ruling 10.1). Spec:
 * hrn:node:hadronmemory.com:specs:cor:api:010:01 (Proposed line).
 *
 * Both refusals are `BAD_USER_INPUT` with one fixed sentence (the code is the contract; the message names the
 * condition only). Callers judge them AFTER their own authorization gate, so a refused caller gets the gate's answer
 * whatever the values (the #2984 rule), and BEFORE their first write.
 */
import { GraphQLError } from 'graphql';

export const BILLING_MEMBER_ROLE_REFUSAL =
  'BILLING is a platform role and cannot be given to a member, a subscription or an invitation.';

export const BILLING_COMBINED_ROLE_REFUSAL = 'BILLING cannot be combined with another platform role.';

/**
 * Refuse BILLING as the role of an organization member, a memory subscription or an invitation. Every write of a
 * `Role`-typed member column that takes caller input calls this; the inventory pin (G1 in
 * `resolvers.billingRole5012.test.ts`) fails when a new one does not.
 */
export function refuseBillingMemberRole(role: string | null | undefined): void {
  if (role === 'BILLING') {
    throw new GraphQLError(BILLING_MEMBER_ROLE_REFUSAL, { extensions: { code: 'BAD_USER_INPUT' } });
  }
}

/** Refuse a platform-roles list that holds BILLING together with any other role (gate ruling 10.1). */
export function refuseCombinedBillingRole(roles: readonly string[]): void {
  if (roles.includes('BILLING') && new Set(roles).size > 1) {
    throw new GraphQLError(BILLING_COMBINED_ROLE_REFUSAL, { extensions: { code: 'BAD_USER_INPUT' } });
  }
}

/** The platform roles that rank in an access threshold: every `Role` but BILLING. */
export type ThresholdRole = 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER';

/**
 * Drop BILLING from a platform-roles list before handing it to a consumer typed on the four threshold roles (the
 * shared `@hadron-memory/access-control` `Subject`). BILLING confers no read, write or management access anywhere,
 * so leaving it out of an effective-access computation changes no answer; it only keeps the four-valued type honest.
 */
export function thresholdRoles(roles: readonly string[] | undefined): ThresholdRole[] | undefined {
  return roles?.filter((r): r is ThresholdRole => r !== 'BILLING');
}

/**
 * #5097 (hrn:node:hadronmemory.com:specs:cor:api:010:01, Decided by Holger 2026-11-24, "Refuse"): is this a principal
 * whose ONLY platform role is BILLING? Such a principal does the ledger writes and the owner-limit calls (#5114) and nothing
 * else: it is refused on every
 * authenticated surface that checks no role (GraphQL outside {@link BILLING_ONLY_FIELDS}, `/graphql/schema`, the
 * session-outcome route, `/mcp`), so a leaked billing key cannot mint a successor key, create an organization, accept
 * an invitation or open MCP.
 *
 * Judged on the request's resolved roles, which the HTTP auth reads from the stored user row on every request and an
 * open MCP connection re-presents on every request, so a role change takes effect on the next request. BILLING beside
 * another role is not billing-only (`updateUserRoles` refuses that list, ruling 10.1; a merge that unions roles is
 * #5098). An App key carries no user and no roles, and an impersonated session carries `roles: []`, so neither is ever
 * billing-only here.
 */
export function isBillingOnlyPrincipal(auth: { userId?: string; roles?: readonly string[] } | null | undefined): boolean {
  if (!auth?.userId) return false;
  const roles = auth.roles ?? [];
  return roles.length > 0 && roles.every((r) => r === 'BILLING');
}

/**
 * #5097: the GraphQL root fields a billing-only principal may select: the two ledger writes, the three owner-limit calls
 * (#5114, hrn:node:hadronmemory.com:specs:cor:acl:150:06: each checks the role itself, through
 * `mayAdministerOwnerLimits`), and `__typename`. A field added here must judge the role in its own resolver: this list
 * only lets the operation reach it.
 */
export const BILLING_ONLY_FIELDS: ReadonlySet<string> = new Set([
  'grantCredits', 'adjustCredits', 'ownerLimits', 'setOwnerLimits', 'clearOwnerLimits', '__typename',
]);
