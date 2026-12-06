/**
 * #6153: `Query.globalSearch`, moved verbatim out of `auth`'s org and user query map. The search itself is
 * `platform/lib/global-search`, and the resolver scopes it by memories, Apps and tasks; `auth` is to import nothing
 * from above. `composition` spreads this map directly after `orgQueries`.
 */
import { type Context, getAccessibleMemoryIds, recordedKeyRead } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { SCOPE_NARROWED, type SearchScopeResolution, resolveNamedScopeForQuery, scopeInfoOf } from '../../../../core/lib/scopes.js';
import { type SearchEntityType, type SearchField, type SearchPrincipal, globalSearch as runGlobalSearch } from '../../../lib/global-search/index.js';
import { getMemberOrgIds } from '../../../../auth/lib/auth/memberOrgIds.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { appKeyCaller } from '../../../lib/appKeyScopes/scopes.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { mayReadAppTasks } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';

/**
 * #3945: the Apps a caller's task read could ever admit, as an App `where` (a superset that tracks `isAppParticipant`
 * closely; `mayReadAppTasks` still decides): live Apps it owns, is an AppMember of (any role), or whose org it holds
 * CONTRIBUTOR+ in (a READER is a member but not a task actor); a bound worker session instead gets only the App it drives (the gate judges it nowhere else). Under
 * impersonation only the shared org's Apps. A platform admin may read any ORG App through the org gate, so its scope is every org App plus the
 * user-owned Apps it owns or is a member of (a user-owned App has no admin arm); a caller with no user gets nothing.
 */
export async function taskAppScopeFor(ctx: Context, isPlatformAdmin: boolean): Promise<Record<string, unknown> | undefined> {
  // A bound worker is judged by `resolveTaskActor` for its OWN App only, before any person or platform-admin arm, so
  // its candidate set is that one App however much the holding person could otherwise read.
  const workerId = currentActor().workerId;
  if (workerId) {
    if (!ctx.userId) return { id: { in: [] } };
    const w = await ctx.db.worker.findUnique({ where: { id: workerId }, select: { appId: true } });
    if (!w) return { id: { in: [] } };
    const and: Record<string, unknown>[] = [{ deletedAt: null }, { id: w.appId }];
    if (ctx.impersonation) and.push({ organizationId: ctx.impersonation.orgId });
    return { AND: and };
  }
  if (!ctx.userId) return { id: { in: [] } };
  // A platform admin may read every ORG-owned App through the org gate, but a user-owned App admits only its owner
  // and AppMembers (no platform-admin arm; `isAppParticipant`), so the admin's scope is every org App plus its own.
  const actorOrgs = isPlatformAdmin
    ? []
    : await ctx.db.orgMember.findMany({
        where: { userId: ctx.userId, role: { in: ['CONTRIBUTOR', 'ADMIN', 'OWNER'] }, ...LIVE_ORG_MEMBERSHIP },
        select: { organizationId: true },
      });
  const or: Record<string, unknown>[] = [
    { ownerUserId: ctx.userId },
    { members: { some: { userId: ctx.userId } } },
    isPlatformAdmin ? { organizationId: { not: null } } : { organizationId: { in: actorOrgs.map((m) => m.organizationId) } },
  ];
  // `isAppParticipant` refuses an org App whose org is soft-deleted (the Apps keep `deletedAt` NULL), so those never
  // enter the walk either.
  const and: Record<string, unknown>[] = [
    { deletedAt: null },
    { OR: [{ organizationId: null }, { organization: { deletedAt: null } }] },
    { OR: or },
  ];
  if (ctx.impersonation) and.push({ organizationId: ctx.impersonation.orgId });
  return { AND: and };
}

/**
 * #3945 / #3972: the per-kind task read gate as the search's per-App closure: `mayReadAppTasks` on the FULL request context
 * (so an impersonated session is confined to its shared org by `isAppParticipant`, cor:acl:100:03 / cor:acl:040:07), minus
 * the ruled userless carve-out (an App key or a userless run gets no task hits even where the direct read admits it).
 */
export function taskReadGateFor(ctx: Context): (appId: string) => Promise<boolean> {
  return async (appId) => ((isRunPrincipal(ctx) && !ctx.userId) || appKeyCaller(ctx) ? false : mayReadAppTasks(ctx, appId));
}

export const globalSearchQueries = {
    globalSearch: recordedKeyRead(async (
      _: unknown,
      {
        query,
        entityTypes,
        fields,
        orgRef: orgRefArg,
        limit,
        offset,
        scope,
        appRef,
      }: {
        query: string;
        entityTypes?: SearchEntityType[] | null;
        fields?: SearchField[] | null;
        orgRef?: string | null;
        limit?: number | null;
        offset?: number | null;
        /** Spec 049 Phase 3 — a scope named in the call (see findNodes). */
        scope?: string | null;
        appRef?: string | null;
      },
      ctx: Context,
    ) => {
      // Spec 049 Phase 3 — a named scope narrows the Memory + Node slices to
      // the scope's memories (already ∩ access, S2); `global` becomes the
      // organization narrowing below. Nothing else changes; omitted ⇒ pre-049.
      let orgId = orgRefArg;
      let scopeRes: SearchScopeResolution | null = null;
      if (scope != null && scope.trim() !== '') {
        scopeRes = await resolveNamedScopeForQuery(ctx, scope, appRef ?? null, orgId ?? null);
        if (scopeRes.kind === 'global') orgId = scopeRes.orgScopeId;
      }
      // Build the access principal from ctx using the SAME gates as the
      // per-kind queries, so a global hit can never reach something the caller
      // couldn't open directly. getAccessibleMemoryIds already carves out other
      // users' personal/private (even for admin); getMemberOrgIds scopes the
      // org-rooted slices. App-Key callers (no userId) get no org-read → [].
      const isPlatformAdmin = !!ctx.roles?.includes('ADMIN') || !!ctx.roles?.includes('OWNER');
      const accessibleMemoryIds = await getAccessibleMemoryIds(ctx);
      // The caller's member orgs (admin included) — both the default org scope
      // for non-admins and the membership gate for orgId. Computed once.
      const callerOrgIds = ctx.userId
        ? await getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId)
        : [];
      let orgIds: string[] | null = isPlatformAdmin ? null : callerOrgIds;

      // #463: optional single-org narrowing. orgScopeId AND-constrains the
      // Memory + Node slices to that org's memories (never widening access);
      // orgIds: [orgId] confines the org-rooted slices. Uniform member-only —
      // the active org must be one the caller is a member of (NO platform-admin
      // bypass); a non-member orgId gets an empty page (no org-existence
      // disclosure).
      let orgScopeId: string | null = null;
      if (orgId != null) {
        let resolvedOrgId: string;
        try {
          ({ id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgId));
        } catch {
          return { hits: [], total: 0, degraded: [] };
        }
        // An App key's organization is its credential (cor:api:100): it may
        // narrow to its OWN App's org, as findNodes already allows — the two
        // scoped surfaces must agree (Codex on PR #1161).
        let appKeyOrgId: string | null = null;
        if (!ctx.userId && ctx.appId) {
          appKeyOrgId = (await ctx.db.app.findUnique({ where: { id: ctx.appId }, select: { organizationId: true } }))?.organizationId ?? null;
        }
        if (!callerOrgIds.includes(resolvedOrgId) && appKeyOrgId !== resolvedOrgId) {
          return { hits: [], total: 0, degraded: [] };
        }
        orgIds = [resolvedOrgId];
        orgScopeId = resolvedOrgId;
      }

      const principal: SearchPrincipal = {
        viewerUserId: ctx.userId ?? null,
        isPlatformAdmin,
        // A scope's list is already the caller's readable subset of it (S2), so
        // handing it over as the accessible set narrows and never widens.
        accessibleMemoryIds: scopeRes?.memoryIds ?? accessibleMemoryIds,
        orgIds,
        // #609: the caller's OWN member orgs — the Organization slice uses this
        // so an admin still finds a hidden org they belong to.
        viewerOrgIds: callerOrgIds,
        orgScopeId,
        impersonationOrgId: ctx.impersonation?.orgId ?? null,
        // #3945: the per-kind task read gate, reused as-is, minus the ruled userless carve-out: an App key or a userless run
        // gets no task hits even where the direct read would admit it (every admitting arm of resolveTaskActor needs a user).
        taskAppScope: await taskAppScopeFor(ctx, isPlatformAdmin),
        taskReadGate: taskReadGateFor(ctx),
      };
      const res = await runGlobalSearch(ctx.db, { query, entityTypes, fields, limit, offset }, principal);
      if (!scopeRes) return res;
      return {
        ...res,
        scope: await scopeInfoOf(ctx, scopeRes),
        degraded: scopeRes.droppedCount > 0 ? [...res.degraded, SCOPE_NARROWED] : res.degraded,
      };
    }, (out) => out.hits.length),
};
