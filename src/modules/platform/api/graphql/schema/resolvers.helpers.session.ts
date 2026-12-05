/**
 * Resolver helpers for sessions: who may write one, which sessions a caller may see, and the session's GraphQL input.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and sessions are `platform`'s.
 */
import { type Context, isPlatformAdmin } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { appPrincipalSessionWriteAllowed } from '../../../lib/sessionOwnership.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { boundSessionPrivacyFilter } from '../../../lib/auth/sessionPrivacy.js';
import { isStrictOwner } from '../../../../auth/lib/auth/strictOwner.js';

/**
 * #931: write gate for session mutations (`updateSession` / `endSession`).
 * A session may be written by: a platform ADMIN/OWNER; the App it belongs to
 * (App-key caller); or the user it is attributed to (identity-scoped — not
 * via impersonation, #876 class). Deliberately NARROWER than the session read
 * gates: org membership grants read, never write. Before #931 `endSession`
 * was ungated — any authenticated principal holding a session id could end
 * it and overwrite its summary (and, post-#928, free another driver's
 * persona, since "taken" derives from active sessions).
 */
export async function requireSessionWriteAccess(
  ctx: Context,
  session: { appId: string | null; userId: string | null; launchOperationId: string | null; memoryId: string | null },
): Promise<void> {
  // #1647 (cor:acl:010:02, strict owner wins; Holger's A, #13061): a platform admin's authority stops at a session bound
  // to ANOTHER user's personal/private memory, and stops TERMINALLY. The admin role confers nothing there, and neither
  // does an attribution that role could otherwise fall back on (the admin's own session bound to someone else's memory
  // is refused too). `memoryId` is REQUIRED so a caller that forgot to select it fails to compile.
  if (isPlatformAdmin(ctx)) {
    if (await boundToForeignStrictMemory(ctx, session.memoryId)) throw authorizationDenied();
    return;
  }
  // App branch: PURE App-key principals only (#932 Codex P1). A hybrid
  // principal — a user with an active-App selection, the MCP auth shape —
  // must NOT inherit App authority, or any co-member of an App could end
  // another member's session (and free their persona). GraphQL App-key
  // contexts carry no userId, so this is a no-op for them; it exists so a
  // Context built from MCP auth (userId + selected appId) can't widen.
  // #1934 (cor:agt:070:04): an App key writes only user-less sessions
  // (Holger's ruling A, #11860), never a host-launched one, and a key that
  // ever held host:operate writes none — the shared predicate MCP's
  // hadron_end_session uses too.
  if (!ctx.userId) {
    // #1969: a host key's refusal here is recorded (cor:agt:070:07), apart, after the decision.
    if (await appPrincipalSessionWriteAllowed(ctx.db, ctx, session)) return;
    throw authorizationDenied();
  }
  if (session.userId === ctx.userId && !ctx.impersonation) return;
  throw authorizationDenied();
}

/** Is the memory another user's personal/private one, which no admin role or impersonation reaches? */
async function boundToForeignStrictMemory(ctx: Context, memoryId: string | null): Promise<boolean> {
  if (!memoryId) return false;
  const memory = await ctx.db.memory.findUnique({ where: { id: memoryId }, select: { class: true, userId: true } });
  if (!memory || (memory.class !== 'personal' && memory.class !== 'private')) return false;
  return !isStrictOwner(ctx, memory.userId);
}

/** Prisma `where` clause that restricts sessions to the caller's scope. */
export async function sessionScopeFilter(ctx: Context): Promise<Record<string, unknown>> {
  return { AND: [await sessionAudienceFilter(ctx), boundSessionPrivacyFilter(ctx)] };
}

/** Existing session audience, intersected with bound-memory privacy by sessionScopeFilter. */
async function sessionAudienceFilter(ctx: Context): Promise<Record<string, unknown>> {
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) return {};
  // App Key path — sessions belonging to the authenticated App.
  if (ctx.appId) return { appId: ctx.appId };
  // JWT user — sessions for Apps in any org the user is a member of, PLUS
  // sessions attributed to the user themself (#929 review P1: a session
  // started outside any App context — the CLI coding case — has appId null,
  // so without the userId branch its own creator could not list it).
  // Identity-scoped, so the self branch does not apply via impersonation
  // (#876 class: impersonation stays bounded to the shared org's Apps).
  if (ctx.userId) {
    const memberships = await ctx.db.orgMember.findMany({
      where: {
        userId: ctx.userId,
        ...LIVE_ORG_MEMBERSHIP,
        // Impersonation: sessions of the shared org's Apps only.
        ...(ctx.impersonation ? { organizationId: ctx.impersonation.orgId } : {}),
      },
      select: { organizationId: true },
    });
    const orgIds = memberships.map((m: { organizationId: string }) => m.organizationId);
    const clauses: Record<string, unknown>[] = [];
    if (orgIds.length > 0 || !ctx.impersonation) {
      const apps = await ctx.db.app.findMany({
        where: {
          deletedAt: null,
          OR: [
            ...(orgIds.length ? [{ organizationId: { in: orgIds } }] : []),
            ...(!ctx.impersonation ? [{ ownerUserId: ctx.userId }] : []),
          ],
        },
        select: { id: true },
      });
      if (apps.length > 0) clauses.push({ appId: { in: apps.map((a) => a.id) } });
    }
    if (!ctx.impersonation) clauses.push({ userId: ctx.userId });
    if (clauses.length === 0) return { id: '__none__' };
    return clauses.length === 1 ? clauses[0] : { OR: clauses };
  }
  return { id: '__none__' }; // unauthenticated — no sessions
}

// #980: `worker: true` eager-loads the bound Worker so `Session.worker`
// resolves list pages in one query — the repo has no DataLoader and
// Query.sessions serves 200-row pages, so a per-row field resolver would be a
// straight N+1. Full row (not a select): the Worker type's scalar fields all
// come from it, and its OWN field resolvers (app/agent — which self-guard,
// #552) fetch on demand.
// Session.events is resolved lazily with its own access gate and SQL limit.
// A nested take across multiple sessions fetches all event rows in Prisma's
// query strategy before trimming them, even when events were not selected.
export const SESSION_INCLUDE = {
  worker: true,
};

export interface SessionInput {
  id: string;
  type?: string;
  repo?: string;
  branch?: string;
  prNumber?: number;
  customerId?: string;
  language?: string;
  llmModel?: string;
  parentSessionId?: string;
  prevSessionId?: string;
  // #928 coding-session provenance.
  transcriptPath?: string;
  host?: string;
  tool?: string;
  // #1707 / cor:agt:060:04: the model family this session runs as. Omitted:
  // derived from llmModel, then tool (src/lib/agentTasks/family.ts).
  family?: string | null;
  // #4291: the effort this session runs at, as the launcher applied it (src/lib/agentTasks/runSettings.ts).
  effort?: string | null;
  // #928 / cor:api:140: the role-Agent driving this session (PK or URN).
  agentRef?: string;
  // #943 / cor:api:140: the App this session is a unit of work for (PK or URN),
  // gated on the caller's membership of that App.
  appRef?: string;
  // #974 / cor:agt:020:03: the Worker (named casting) this session works as.
  // THREE forms, told apart by shape (never a fallback chain): an id, a
  // `hrn:worker:…` URN (#991), or the worker's NAME (#990).
  //
  // The NAME form is App-SCOPED — names are unique only within an App — so it
  // requires App context (appRef, an App-key credential, or an MCP active-App
  // selection) and refuses SESSION_WORKER_NAME_NEEDS_APP without one. It is
  // gated on the staff read gate before the lookup, since resolving a name
  // discloses roster membership that the id and URN forms never do.
  //
  // Gated for all three: the worker must belong to the session's App; a retired
  // worker refuses; a taken worker refuses WORKER_TAKEN unless force (#940).
  workerRef?: string;
  // #1726: the worker this bind's worker reports to (id, URN or name in the
  // session's App). Sets it only when unset; omitted leaves it unchanged.
  reportsTo?: string | null;
  // #940: explicit informed-takeover override for a WORKER_TAKEN refusal.
  force?: boolean;
  // #1709: a host-launched agent's single-use launch grant (cor:agt:070:08).
  launchGrant?: string | null;
  // #4306: false, with a launchGrant, says the start did not apply its run settings: the bind inherits none of them.
  startSettingsApplied?: boolean | null;
  // The session's stated intent (Session.plan) — MCP's hadron_start_session
  // description lands here since it delegates to startSession (#940 parity).
  plan?: string;
}
