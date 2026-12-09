// orgQueries — extracted from resolvers.ts Query (split step 3). No behavior change.
// Spec 049 Phase 3 — the search ladder's GraphQL entry + disclosure envelope.
import { resolveOrgRef } from '../../../lib/entityRef/orgRef.js';
import { resolveUserRef } from '../../../lib/entityRef/userRef.js';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { getMemberOrgIds } from '../../../lib/auth/memberOrgIds.js';
import { discoverableOrgWhere, publicReadableMemoryWhere } from '../../../lib/orgDiscoverability.js';
import { orgRowToRef, agentRowToRef, memoryRowToRef } from './publicRefs.js';
import { GraphQLError } from 'graphql';
import { searchContains } from '../../../../../shared/integrations/db/provider.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { resolveOrgScope } from '../../../lib/auth/orgScope.js';
import { ORG_OWN_INCLUDE } from './orgInclude.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../lib/auth/liveOrgMembership.js';
import { unauthenticatedError } from '../../../../../shared/lib/refusals.js';

export const orgQueries = {
    // #473 — the uniform single-user read. ref = PK or hrn:user:<handle>.
    // Gate mirrors resolveUrn's user branch: self, platform ADMIN/OWNER, or a
    // caller sharing ≥1 org with the target; everyone else gets null — denied
    // and missing indistinguishable, preserving #384's anti-enumeration
    // posture. PII fields stay gated by the User field resolvers.
    user: async (_: unknown, { ref }: { ref: string }, ctx: AuthRequest) => {
      let id: string;
      try {
        ({ id } = await resolveUserRef(ctx.db, ref));
      } catch (e) {
        // Genuine miss → null; malformed URN / unexpected errors propagate.
        if (!(e instanceof UserNotFoundError)) throw e;
        return null;
      }
      const isGlobalAdmin =
        !!ctx.roles?.includes('ADMIN') || !!ctx.roles?.includes('OWNER');
      if (!isGlobalAdmin && ctx.userId !== id) {
        if (!ctx.userId) return null;
        // Caller shares ≥1 org with the target — single query via the
        // org-membership relation (mirrors resolveUrn's user branch).
        const shared = await ctx.db.orgMember.findFirst({
          where: {
            userId: ctx.userId,
            deletedAt: null,
            // Impersonation: co-membership counts only in the shared org.
            ...(ctx.impersonation ? { organizationId: ctx.impersonation.orgId } : {}),
            organization: { deletedAt: null, members: { some: { userId: id, deletedAt: null } } },
          },
          select: { organizationId: true },
        });
        if (!shared) return null;
      }
      return ctx.db.user.findUnique({ where: { id } });
    },

    // #473 — the uniform paginated user list; replaces the admin-only users
    // list and searchUsers. Platform ADMIN/OWNER: every live user, query
    // optional. Everyone else: query REQUIRED (blank/omitted → empty page),
    // with the enumeration-safe matching #384 / cor:acl:070:02 established:
    // public identifiers (handle, githubUsername) match by substring, email
    // by EXACT equality, and a `name` match counts only for a viewer allowed
    // to see that name (self/admin, or a co-member). The co-member
    // restriction is pushed INTO the query — not a post-filter — so the page
    // cap can't drop a legitimately visible co-member behind a wall of
    // name-only stranger matches.
    users: async (
      _: unknown,
      {
        filter,
        limit,
        offset,
      }: {
        filter?: { query?: string | null } | null;
        limit?: number | null;
        offset?: number | null;
      },
      ctx: AuthRequest,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const page = async (where: Record<string, unknown>) => {
        const [total, items] = await Promise.all([
          ctx.db.user.count({ where }),
          take === 0
            ? Promise.resolve([])
            : ctx.db.user.findMany({
                where,
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
                skip,
                take,
              }),
        ]);
        return { items, total };
      };

      const q = filter?.query?.trim() ?? '';
      const isPlatformAdmin = !!ctx.roles?.some((r) => r === 'ADMIN' || r === 'OWNER');
      if (isPlatformAdmin && q === '') {
        return page({ deletedAt: null });
      }
      if (!ctx.userId && !isPlatformAdmin) throw unauthenticatedError();
      // A blank query would make `contains: ''` match every row, re-opening
      // the enumeration path #384 closes — return an empty page instead.
      if (q === '') return { items: [], total: 0 };

      const viewerOrgIds = isPlatformAdmin
        ? []
        : await getMemberOrgIds(ctx.db, ctx.userId!, ctx.impersonation?.orgId);
      const nameMatch = isPlatformAdmin
        ? searchContains('name', q)
        : {
            AND: [
              searchContains('name', q),
              // target shares an org with the viewer (so the viewer may see the name)
              { memberships: { some: { organizationId: { in: viewerOrgIds }, deletedAt: null } } },
            ],
          };
      return page({
        deletedAt: null,
        OR: [
          searchContains('handle', q),
          searchContains('githubUsername', q),
          { email: { equals: q, mode: 'insensitive' } },
          nameMatch,
        ],
      });
    },

    me: async (_: unknown, __: unknown, ctx: AuthRequest) => {
      if (!ctx.userId) return null;
      return ctx.db.user.findUnique({ where: { id: ctx.userId } });
    },

    /**
     * #3532 (cor:aut:010:05, rulings 0171-0174, 0192-0194): the answer for THIS request's own credential. Reads the
     * context only: no database access, no argument, so it is no token oracle and adds no per-cause branch. A check
     * that could not complete is the ordinary internal error (cor:api:260:01), never REFUSED.
     */
    // `async` only to match the resolver map's type. Only the /graphql context builder (the single ApolloServer) sets
    // `credentialStatus`; MCP calls resolver functions directly and never executes this field, so a context without
    // a status can only be a plumbing fault, which this field answers as the internal error rather than guess (#3537
    // BLIND P2-3, decided).
    authenticationStatus: async (_: unknown, __: unknown, ctx: AuthRequest) => {
      switch (ctx.credentialStatus) {
        case 'authenticated': return 'AUTHENTICATED';
        case 'refused': return 'REFUSED';
        case 'anonymous': return 'ANONYMOUS';
        // 'unavailable', and a context nothing resolved a status for: the credential check is incomplete.
        default: throw new Error('authenticationStatus: the credential check did not complete');
      }
    },

    // #562: expose the request's already-resolved AuthContext (cor:aut:020:02)
    // read-only. Current-request only — there is no token argument, so this is
    // never an oracle. A credential that didn't resolve leaves both appId and
    // userId unset; we return null identically for revoked / never-existed /
    // malformed (no reason-leak). The `user` and `apiKey` fields resolve lazily
    // on the AuthContext type (resolvers.types.ts) from the ids threaded here.
    authContext: async (_: unknown, __: unknown, ctx: AuthRequest) => {
      const principalType = ctx.appId ? 'APP' : ctx.userId ? 'USER' : null;
      if (!principalType) return null;
      return {
        principalType,
        userId: ctx.userId ?? null,
        appId: ctx.appId ?? null,
        agentId: null, // reserved — no agent-credential principal today
        apiKeyId: ctx.apiKeyId ?? null,
        // Admin impersonation: the acting-as facts of this credential (the
        // ImpersonationInfo field resolvers hydrate actorUser lazily).
        impersonation: ctx.impersonation
          ? {
              sessionId: ctx.impersonation.sessionId,
              actorUserId: ctx.impersonation.actorUserId,
              organizationId: ctx.impersonation.orgId,
              expiresAt: ctx.impersonation.expiresAt,
              readOnly: true,
            }
          : null,
      };
    },

    // #473 — the uniform paginated organization list; replaces organizations
    // (admin, all) + myOrganizations (memberships). Members get their member
    // orgs (App-key callers their own App's org); platform ADMIN/OWNER keep
    // the established unscoped reach over every live org. filter.memberOnly
    // restricts the list to the caller's own memberships even for a platform
    // admin (the old myOrganizations semantics, as a slice-as-filter —
    // cor:api:120:03) so clients resolving "my orgs" (nav, active-org) don't
    // receive every live org when the caller happens to be an admin.
    organizations: async (
      _: unknown,
      {
        filter,
        limit,
        offset,
      }: {
        filter?: { memberOnly?: boolean | null } | null;
        limit?: number | null;
        offset?: number | null;
      },
      ctx: AuthRequest,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const isPlatformAdmin =
        !!ctx.roles?.includes('ADMIN') || !!ctx.roles?.includes('OWNER');
      let where: Record<string, unknown>;
      if (isPlatformAdmin && !filter?.memberOnly) {
        // Spec 048: `isVisible` was dropped with the auto-personal org — every
        // org is now a real (listable) org, so a platform admin's default org
        // listing is simply every non-deleted org.
        where = { deletedAt: null };
      } else {
        // Membership scope — for non-admins (unchanged default) and for any
        // caller with filter.memberOnly (a no-op for non-admins, whose default
        // scope IS their memberships). resolveOrgScope excludes revoked
        // (soft-deleted) memberships. Without an orgId argument it never
        // returns null today, but handle it like the sibling list resolvers
        // (empty page) instead of asserting — a future orgId addition or
        // helper refactor must degrade, not crash (PR #479 review).
        const scope = await resolveOrgScope(ctx);
        if (!scope) return { items: [], total: 0 };
        where = { deletedAt: null, id: { in: scope.memberOrgIds } };
      }
      const [total, items] = await Promise.all([
        ctx.db.organization.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.organization.findMany({
              where,
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              skip,
              take,
              include: ORG_OWN_INCLUDE,
            }),
      ]);
      return { items, total };
    },

    organization: async (_: unknown, { ref }: { ref: string }, ctx: AuthRequest) => {
      // 007-entity-id-or-urn: ref may be ID, bare URN, or prefixed URN.
      const { id: resolvedId } = await resolveOrgRef(ctx.db, ref);
      const isAdmin = !!ctx.roles?.includes('ADMIN') || !!ctx.roles?.includes('OWNER');
      const isMember =
        ctx.userId && (!ctx.impersonation || ctx.impersonation.orgId === resolvedId)
          ? !!(await ctx.db.orgMember.findFirst({
              where: { organizationId: resolvedId, userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP },
            }))
          : false;
      if (!isMember) {
        // Spec 048: `isVisible` was dropped with the auto-personal org. Every org
        // is now listable, so a platform admin may resolve any org by ref; a
        // non-admin non-member is still Forbidden (membership is the read gate).
        //
        // TYPED, matching the two sibling refusals in this file. A bare
        // `Error` reaches the wire as INTERNAL_SERVER_ERROR, so every client
        // has to decide between "you may not read this org" and "the API is
        // broken" by reading prose — and the portal could not, which is why it
        // mapped INTERNAL_SERVER_ERROR to 404 and told users their org did not
        // exist whenever the backend was down (hadron-portal#843).
        // conventions:the-error-code-is-the-contract-the-prose-is-not.
        if (!isAdmin) {
          throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
        }
      }
      return ctx.db.organization.findUnique({ where: { id: resolvedId }, include: ORG_OWN_INCLUDE });
    },

    // cor:acl:080:02 — the sanitized PUBLIC view for the non-member discovery
    // path. Returns non-null ONLY for a discoverable org (activated + public
    // footprint); everything else — non-discoverable, unresolvable, malformed —
    // collapses to null (denied ≡ not-found, anti-enumeration). Selects only the
    // safe scalar fields; the PublicOrganization field resolvers expose just the
    // org's public memories/agents, never the leaky full-Organization surface.
    publicOrganization: async (_: unknown, { ref }: { ref: string }, ctx: AuthRequest) => {
      let resolvedId: string;
      try {
        ({ id: resolvedId } = await resolveOrgRef(ctx.db, ref));
      } catch {
        return null;
      }
      return ctx.db.organization.findFirst({
        where: { AND: [{ id: resolvedId }, discoverableOrgWhere()] },
        select: { id: true, name: true, urn: true, listedOnMarketplace: true },
      });
    },

    // cor:acl:080:04 — the marketplace catalogue. Public (no membership). Each is
    // a paginated { items, total } of sanitized flat refs, ordered (name, id) for
    // stable paging. Only listedOnMarketplace + publicly-accessible resources; a
    // resource's own listing controls its presence — an org card links out to
    // publicOrganization(ref:) for the full (public) footprint.
    marketplaceOrganizations: async (
      _: unknown,
      { limit, offset }: { limit?: number | null; offset?: number | null },
      ctx: AuthRequest,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const where = { deletedAt: null, listedOnMarketplace: true } as const;
      const [total, rows] = await Promise.all([
        ctx.db.organization.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.organization.findMany({
              where,
              select: { id: true, name: true, urn: true },
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              skip,
              take,
            }),
      ]);
      return { items: rows.map(orgRowToRef), total };
    },
    marketplaceAgents: async (
      _: unknown,
      { limit, offset }: { limit?: number | null; offset?: number | null },
      ctx: AuthRequest,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const where = { deletedAt: null, listedOnMarketplace: true, visibility: 'PUBLIC' } as const;
      const [total, rows] = await Promise.all([
        ctx.db.agent.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.agent.findMany({
              where,
              select: { id: true, name: true, urn: true, description: true },
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              skip,
              take,
            }),
      ]);
      return { items: rows.map(agentRowToRef), total };
    },
    marketplaceMemories: async (
      _: unknown,
      { limit, offset }: { limit?: number | null; offset?: number | null },
      ctx: AuthRequest,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const where = { listedOnMarketplace: true, ...publicReadableMemoryWhere() };
      const [total, rows] = await Promise.all([
        ctx.db.memory.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.memory.findMany({
              where,
              select: { id: true, name: true, urn: true, shortDescription: true },
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              skip,
              take,
            }),
      ]);
      return { items: rows.map(memoryRowToRef), total };
    },

    invitation: async (_: unknown, { slug }: { slug: string }, ctx: AuthRequest) => {
      const invite = await ctx.db.userInvitation.findUnique({
        where: { slug },
        select: {
          deletedAt: true,
          memberRole: true,
          maxActivations: true,
          expiresAt: true,
          sender: { select: { name: true, githubUsername: true } },
          organization: { select: { name: true } },
          _count: { select: { activations: true } },
        },
      });
      if (!invite || invite.deletedAt) return null;
      return {
        memberRole: invite.memberRole,
        maxActivations: invite.maxActivations,
        expiresAt: invite.expiresAt,
        sender: invite.sender,
        organization: invite.organization,
        activationCount: invite._count.activations,
      };
    },

};
