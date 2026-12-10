import { resolveOrgRef } from '../entityRef/orgRef.js';
import type { AuthRequest } from './authRequest.js';
import { LIVE_ORG_MEMBERSHIP } from './liveOrgMembership.js';

/**
 * (#6153: moved unchanged from `core/api/graphql/schema/resolvers.helpers.ts`, which still exports it. It asks only
 * what `auth` owns: the caller's memberships, and for an App key the organization of its App.)
 *
 * cor:api:100:01 — resolve the caller's organization scope for a uniform
 * find-many query.
 *
 * Returns `{ memberOrgIds, scopedOrgId }` where `memberOrgIds` is the org set
 * the query should range over (the caller's memberships, or `[orgId]` when a
 * valid scope was requested), or `null` when the `orgId` gate fails —
 * unresolvable ref OR non-member — in which case the caller must return an
 * EMPTY page (no org-existence disclosure, no platform-admin bypass).
 *
 * App-key callers' "member org" is their own App's org (their access is
 * already confined to it).
 */
export async function resolveOrgScope(
  ctx: AuthRequest,
  orgId?: string | null,
): Promise<{ memberOrgIds: string[]; scopedOrgId: string | null } | null> {
  let memberOrgIds: string[] = [];
  if (ctx.userId) {
    const memberships = await ctx.db.orgMember.findMany({
      where: {
        userId: ctx.userId,
        ...LIVE_ORG_MEMBERSHIP,
        // Impersonation: only the session's shared org counts as "member".
        ...(ctx.impersonation ? { organizationId: ctx.impersonation.orgId } : {}),
      },
      select: { organizationId: true },
    });
    memberOrgIds = memberships.map((m) => m.organizationId);
  } else if (ctx.appId) {
    const app = await ctx.db.app.findUnique({
      where: { id: ctx.appId },
      select: { organizationId: true },
    });
    // spec 047: a user-owned App has no org → contributes no org membership.
    memberOrgIds = app?.organizationId ? [app.organizationId] : [];
  }
  if (orgId == null) return { memberOrgIds, scopedOrgId: null };
  let resolvedOrgId: string;
  try {
    ({ id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgId));
  } catch {
    return null;
  }
  if (!memberOrgIds.includes(resolvedOrgId)) return null;
  return { memberOrgIds: [resolvedOrgId], scopedOrgId: resolvedOrgId };
}
