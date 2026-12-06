/**
 * #6153 (slice T of the `auth` pilot): the organization-role gate. Everything it reads is `auth`'s (the caller, the
 * impersonation scope, the `org_members` table), so it lives here. Moved verbatim from
 * `platform/lib/auth/appParticipantRead.ts` (where #3332 had extracted it without body changes); that file and
 * `core/api/graphql/schema/resolvers.helpers.ts` re-export it for their existing importers.
 */
import type { AuthRequest } from './authRequest.js';
import { authorizationDenied } from './authorizationDenied.js';
import { LIVE_ORG_MEMBERSHIP } from './liveOrgMembership.js';
import { cachedManagerOrgRole } from './managerOrgRoles.js';
import { ROLE_ORDER } from './orgRole.js';

export async function requireOrgRole(
  ctx: AuthRequest,
  orgId: string,
  required: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER',
): Promise<void> {
  // Impersonation: the session may only see into its ONE shared org. Without
  // this, a read resolver gating on a NAMED org (dashboard, usage, org detail)
  // would honor the target's memberships in their OTHER orgs. Checked before
  // the platform short-circuit (inert under impersonation anyway — roles: []).
  if (ctx.impersonation && orgId !== ctx.impersonation.orgId) {
    throw authorizationDenied();
  }
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) return;
  if (!ctx.userId) throw authorizationDenied();
  // findFirst (not findUnique on the composite PK) so a REVOKED (soft-deleted)
  // membership no longer authorizes — matches getMemberOrgIds / resolveOrgScope
  // and the memory(ref) resolver's own membership check (PR-475 review, Codex
  // P1: a removed member who still knew an agent/app ref could read it).
  const cached = cachedManagerOrgRole(ctx, orgId);
  const member = cached !== undefined ? (cached === null ? null : { role: cached }) : await ctx.db.orgMember.findFirst({
    where: { organizationId: orgId, userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP },
  });
  if (!member || (ROLE_ORDER[member.role] ?? -1) < ROLE_ORDER[required]) {
    throw authorizationDenied();
  }
}
