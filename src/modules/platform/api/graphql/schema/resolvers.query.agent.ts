// agentQueries — extracted from resolvers.ts Query (split step 3). No behavior change.
import { GraphQLError } from 'graphql';
import { agentHasNoSystemMemory } from '../../../lib/agentSystemMemory.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { decryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { AI_PROVIDER_ENDPOINTS, effectiveApiStyle, effectiveEndpoint } from '../../../lib/aiEndpoint.js';
import {
  NoAiConfigAvailableError,
  DEFAULT_AI_CONFIG_NAME,
  resolveAiConfigWithFallback,
  resolveAiConfigs,
  type AiConfigOwnerType,
} from '../../../lib/aiConfig.js';
import { creditGateActive } from '../../../../billing/lib/metering/switches.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAiConfigUrnRef } from '../../../lib/entityRef/aiConfigRef.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { assertRoleTaskLintSize, lintRoleTasks, toLintEntries } from '../../../lib/roleTaskLint.js';
import { assertAgentTaskSearch, listAgentProcesses, listAgentTasks, openAgentTaskLintSet, reverifyServed, type AgentTaskEntry, type ListedNode } from '../../../lib/agentDefinitionLists.js';
import { readAgentRevisionList } from '../../../lib/agentRevisionSnapshot.js';
import { decryptNodesBatch } from '../../../../core/lib/nodeCrypto.js';
import { loadAgentInstructions } from '../../../lib/taskMatch/instructions.js';
import { resolveNodeContent } from '../../../../core/lib/includes/resolveNodeContent.js';
import { isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';
import {
  type Context,
  type AiServiceConfigRow,
  aiConfigOwnerOf,
  requireOrgRole,
  requireAgentAccess,
  resolveReadableAgentRef,
  requireReadableAgent,
  requireOwnerOrOrgRole,
  resolveOrgScope,
  isPlatformAdmin,
  readAiServiceConfigByUrn,
  requireAiConfigOwnerAdmin,
  AGENT_INCLUDE,
  pageArgs,
  pageEnvelope,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { toGqlAiServiceConfig, toGqlAiServiceConfigForPicker, requireAiConfigPickerAccess, rethrowAiConfigTyped } from './resolvers.helpers.aiConfig.js';
import { forbiddenError, unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { pinnedConfigFor } from '../../../../chatbot/lib/chatbotAiConfig.js';
import { storedChatAiConfigChoice } from '../../../../chatbot/api/graphql/schema/resolvers.chatbotAiConfig.js';

/** Credential cargo follows the selected source's management gate on both projections. */
async function canManageResolvedConfig(ctx: Context, config: AiServiceConfigRow, agentRef?: string | null): Promise<boolean> {
  const { ownerType, ownerId } = aiConfigOwnerOf(config);
  try {
    if (ownerType === 'AGENT') {
      const source = await ctx.db.agent.findFirst({
        where: { id: config.agentId!, deletedAt: null },
        select: { organizationId: true, ownerUserId: true },
      });
      if (!source) throw new AgentNotFoundError(agentRef ?? ownerId);
      await requireOwnerOrOrgRole(ctx, source, 'ADMIN');
    } else {
      // In particular, platform credentials still require platform management.
      await requireAiConfigOwnerAdmin(ctx, ownerType, ownerId);
    }
    return true;
  } catch (error) {
    if (!(error instanceof GraphQLError) || error.extensions.code !== 'FORBIDDEN') throw error;
    return false;
  }
}

/**
 * #1892 — the full Node rows behind a list's entries, in list order, each
 * stamped `inheritedFrom` where the list marked it, so the inherited-node
 * projection (resolvers.inheritedNode.ts) applies to every Node field. The
 * rows are re-read here, so what is served is re-authorized on the version
 * read (`reverifyServed`, Anne's P2-1 on #1896): an entry deleted, moved,
 * overridden, turned boot prompt or made unreadable since the list was built
 * is dropped rather than served.
 */
async function listedEntries<E extends { node: ListedNode }>(ctx: Context, agentId: string, entries: E[]) {
  if (entries.length === 0) return [];
  const { systemMemoryId } = await ctx.db.agent.findUniqueOrThrow({ where: { id: agentId }, select: { systemMemoryId: true } });
  const rows = await ctx.db.node.findMany({ where: { id: { in: entries.map((e) => e.node.id) } } });
  const ok = systemMemoryId ? await reverifyServed(ctx.db, ctx, systemMemoryId, entries.map((e) => e.node), rows) : new Set<string>();
  const served = rows.filter((r) => ok.has(r.id));
  await decryptNodesBatch(ctx.db, served);
  const byId = new Map(served.map((r) => [r.id, r]));
  return entries.flatMap((e) => {
    const row = byId.get(e.node.id);
    if (!row) return [];
    return [{ ...e, node: e.node.inheritedFrom ? Object.assign(row, { inheritedFrom: e.node.inheritedFrom }) : row }];
  });
}

/**
 * #2213 S2 — the row scope of `myAgentSubscriptions`, shared with
 * `myAgentSubscriptionsPage` (hrn:node:hadronmemory.com:specs:cor:api:120:04).
 * Null means the caller has no inventory to read: no user, or an impersonated
 * request (#876 class sweep: identity-scoped and org-unconstrained, it would
 * list the target's subscriptions across every org). The old field answers [],
 * the page the empty page. `AgentSubscription` has the composite key
 * (userId, agentId) and no id, so the tiebreak is the key's other half.
 */
export function myAgentSubscriptionScope(ctx: Context) {
  if (!ctx.userId || ctx.impersonation) return null;
  return {
    where: { userId: ctx.userId } satisfies Prisma.AgentSubscriptionWhereInput,
    orderBy: [{ createdAt: 'desc' as const }, { agentId: 'asc' as const }],
  };
}

/**
 * #2213 S2 — the admission and row scope of `agentSubscriptions`, shared with
 * `agentSubscriptionsPage`. An Agent the caller cannot read answers as absent
 * (#1944); a readable one needs ADMIN of its owning org (005 FR-022). Refuses
 * before returning a scope, so no count or page is read for a refused caller.
 */
export async function agentSubscriptionScope(ctx: Context, agentRef: string) {
  // 007-entity-id-or-urn: agentRef may be ID, bare URN, or prefixed URN.
  const agent = await resolveReadableAgentRef(ctx, agentRef);
  await requireAgentAccess(ctx, agent, 'ADMIN');
  return {
    where: { agentId: agent.id } satisfies Prisma.AgentSubscriptionWhereInput,
    orderBy: [{ createdAt: 'desc' as const }, { userId: 'asc' as const }],
  };
}

export const agentQueries = {
    /**
     * #4488 — an Agent's revisions, newest first, with the slot facts. The gate is restoreRevision's: through the
     * read gate (an unreadable Agent answers as absent, #1944), then ADMIN on the Agent.
     */
    agentRevisions: async (_: unknown, { agentRef }: { agentRef: string }, ctx: Context) => {
      const agent = await resolveReadableAgentRef(ctx, agentRef);
      await requireAgentAccess(ctx, agent, 'ADMIN');
      // #4634 F2: the pin and the rows are ONE snapshot, read after the gate; the gate's own read is not served.
      const read = await readAgentRevisionList(ctx.db, agent.id);
      // #5039: an Agent deleted (or gone) after the gate answers exactly as the gate answers an unreadable one (no existence oracle).
      if (read.kind === 'absent') throw new AgentNotFoundError(agentRef);
      // #5110: typed, so the wire does not mask it as a server fault; repairAgentSystemMemory's code for the same state.
      // Reached only past the read gate and ADMIN, so it tells a non-manager nothing (cor:dmo:050:23 S5, S6).
      if (read.kind === 'no-system-memory') {
        throw agentHasNoSystemMemory(agent.id);
      }
      return read.list;
    },

    /**
     * #1892 (cor:dmo:050:15) — an Agent's tasks across its base chain: every
     * runnable node of its effective system memory and every task a chain
     * index lists, each once, with the listing edge's trigger where one exists.
     * hadron_agent_tasks returns the same list (src/lib/agentDefinitionLists.ts).
     */
    agentTaskList: async (_: unknown, { ref, phrase, limit }: { ref: string; phrase?: string | null; limit?: number | null }, ctx: Context) => {
      // #5360 B7: the argument check runs BEFORE the ref is resolved (and the gate read), so bad input is named
      // BAD_USER_INPUT even for an unknown Agent. listAgentTasks re-asserts it for its direct callers.
      assertAgentTaskSearch({ phrase, limit });
      const { id } = await resolveAgentRef(ctx.db, ref);
      return listedEntries(ctx, id, await listAgentTasks(ctx.db, ctx, id, ref, { phrase, limit }));
    },

    /**
     * #5170 — the role-task set linter (src/lib/roleTaskLint.ts). The set and the gate are agentTaskList's own
     * (openAgentTaskLintSet); each task is hydrated and re-verified as the list serves it (listedEntries).
     * hadron_agent_task_lint calls this resolver.
     */
    agentTaskLint: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      const { id } = await resolveAgentRef(ctx.db, ref);
      const set = await openAgentTaskLintSet(ctx.db, ctx, id, ref);
      // The size refusal is judged on the gated set's count BEFORE anything is hydrated or decrypted.
      assertRoleTaskLintSize(set.entries.length + set.notRunnable.length);
      type Served = Array<{ node: Prisma.NodeGetPayload<object>; trigger: string | null }>;
      const serve = async (es: AgentTaskEntry[]) => toLintEntries((await listedEntries(ctx, id, es)) as unknown as Served);
      const entries = await serve(set.entries);
      const report = await lintRoleTasks(ctx, { entries, listed: set.listed, notRunnable: await serve(set.notRunnable) });
      return { ...report, findings: report.findings.map((f) => ({ ...f, severity: f.severity.toUpperCase() })) };
    },

    /**
     * #5284 (S4 of #4360; Proposed cor:dmo:050:24) — the role task to follow, with its body, or that no task fits.
     * The logic is src/lib/taskMatch/instructions.ts; this binds it to the list's own serving path: candidates are
     * hydrated and re-verified exactly as agentTaskList serves them, and the body is `Node.content`'s own resolution
     * (resolveNodeContent, includes resolved with the caller's access) of the row served as candidates[0].
     * hadron_get_instructions calls this resolver.
     */
    agentInstructions: async (
      _: unknown,
      args: { agentRef?: string | null; appRef?: string | null; phrase?: string | null; eventCode?: string | null },
      ctx: Context,
    ) => loadAgentInstructions(ctx, args, {
      serve: (agentId, entries) => listedEntries(ctx, agentId, entries),
      body: (served) => resolveNodeContent(ctx, served.node as Parameters<typeof resolveNodeContent>[1]),
    }),

    /**
     * #1892 (cor:dmo:050:16) — an Agent's processes: those it starts or owns
     * (its processes index, with triggers), then those it's involved in
     * (derived from stage edges into its tasks). hadron_agent_processes
     * returns the same list.
     */
    agentProcessList: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      const { id } = await resolveAgentRef(ctx.db, ref);
      return listedEntries(ctx, id, await listAgentProcesses(ctx.db, ctx, id, ref));
    },

    // #473 — the uniform single-agent read; the first top-level Agent query
    // (previously reachable only via Organization.agents / App.agents
    // nesting). Gate mirrors resolveUrn's agent branch: a PUBLIC agent
    // resolves for any caller (#551 — marketplace discovery / share links),
    // otherwise member of the Agent's org or platform ADMIN/OWNER. A PUBLIC
    // agent publishes its OWN definition (systemMemoryId / memoryItems /
    // imports); the fields that surface OTHER tenants (apps / appAgents /
    // appCount / orgGrants / importedBy) are scoped to the caller's own access
    // and come back empty for an outsider (#552, #757).
    agent: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      try {
        const { id } = await resolveAgentRef(ctx.db, ref);
        // ONE read, with the includes it serves, and the gate runs on THAT row
        // (Atilla's P2 on #1950: gating an earlier read and serving a later one
        // let a PUBLIC→ORGANIZATION flip between them reach a foreign reader).
        const agent = await ctx.db.agent.findUnique({ where: { id }, include: AGENT_INCLUDE });
        // #551: PUBLIC visibility widens the READ gate to everyone (mirrors the
        // memories PUBLIC carve-out, #362); non-public needs READER. #1944: the
        // shared read gate answers a denied Agent exactly like an absent one,
        // so both come back null here, never FORBIDDEN.
        await requireReadableAgent(ctx, agent, ref);
        return agent;
      } catch (e) {
        // Genuine miss (AgentNotFoundError) → null. A malformed /
        // under-qualified URN throws UrnNotQualifiedError from
        // resolveAgentRef's assertFullyQualifiedUrn and propagates — input
        // errors surface, only not-found is masked to null.
        if (!(e instanceof AgentNotFoundError)) throw e;
        return null;
      }
    },

    // #551 — the public-agent marketplace slice: ALL live PUBLIC agents,
    // readable by ANY caller (member or not, authenticated or not), so an org
    // can discover foreign public agents to subscribe to (008/009
    // AgentOrgGrant; hadron-portal#486). Deliberately a SEPARATE query from the
    // member-scoped agents() list so the cross-org widening is an explicit,
    // bounded surface — never a side effect of a filter value on the default
    // list (contrast memories(filter: { visibility: PUBLIC })). Field-level
    // exposure is slim for non-members (Agent.systemMemoryId /
    // memoryItems / imports gates). filter.type narrows; filter.visibility is
    // ignored (the slice is PUBLIC by definition).
    publicAgents: async (
      _: unknown,
      {
        filter,
        limit,
        offset,
      }: {
        filter?: { type?: string | null } | null;
        limit?: number | null;
        offset?: number | null;
      },
      ctx: Context,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const f = filter ?? {};
      const where = {
        visibility: 'PUBLIC' as never,
        deletedAt: null,
        ...(f.type ? { type: f.type as never } : {}),
      };
      const [total, items] = await Promise.all([
        ctx.db.agent.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.agent.findMany({
              where,
              include: AGENT_INCLUDE,
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              skip,
              take,
            }),
      ]);
      return { items, total };
    },

    // #473 — the uniform paginated agent list. Scope: Agents owned by the
    // caller's member orgs; platform ADMIN/OWNER unscoped get every live
    // Agent. orgRef follows cor:api:100:01 (member -> scope, non-member ->
    // empty page, no disclosure, no admin bypass).
    agents: async (
      _: unknown,
      {
        filter,
        orgRef,
        limit,
        offset,
      }: {
        filter?: {
          type?: string | null;
          visibility?: string | null;
          ownedByMe?: boolean | null;
        } | null;
        orgRef?: string | null;
        limit?: number | null;
        offset?: number | null;
      },
      ctx: Context,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const f = filter ?? {};
      const filters = {
        deletedAt: null,
        ...(f.type ? { type: f.type as never } : {}),
        ...(f.visibility ? { visibility: f.visibility as never } : {}),
      };
      let where: Record<string, unknown>;
      if (f.ownedByMe) {
        // #782 — the caller's OWN user-owned (org-less) agents only, for ALL
        // callers INCLUDING platform ADMIN/OWNER: owner scope is never an
        // admin-bypass surface (mirrors the owner-only personal/private
        // memories slice). Org-less by definition, so orgRef is not consulted;
        // App-key callers (no ctx.userId) get an empty page.
        // #876: user-owned agents are identity-scoped, so an impersonated
        // session sees none — matching callerReadableAgentFilter, which drops
        // its ownerUserId clause the same way. Without this the list returned
        // the target's private agents (their definitions) while
        // Query.agent(ref:) correctly refused them via requireOwnerOrOrgRole.
        if (!ctx.userId || ctx.impersonation) return { items: [], total: 0 };
        where = { ...filters, organizationId: null, ownerUserId: ctx.userId };
      } else {
        const scope = await resolveOrgScope(ctx, orgRef);
        if (!scope) return { items: [], total: 0 };
        const scopedToOrg = scope.scopedOrgId != null;
        // Admin unscoped reach applies only WITHOUT an orgRef — the active-org
        // selection is a membership concept (cor:api:100:01).
        if (isPlatformAdmin(ctx) && !scopedToOrg) {
          // Every live agent EXCEPT another user's user-owned agent — spec 047
          // strict ownership: a user-owned (org NULL, ownerUserId set) agent is
          // owner-only, so even a platform admin doesn't see someone else's in
          // the list (their OWN still show). "org-owned OR mine" as a flat OR is
          // clearer + more index-friendly than a nested NOT/AND (gemini review,
          // #682).
          where = {
            ...filters,
            OR: [{ ownerUserId: null }, { ownerUserId: ctx.userId ?? '__none__' }],
          };
        } else {
          // Org-scoped view. In the DEFAULT (no orgRef) view, also surface the
          // caller's OWN user-owned agents (org NULL) — otherwise a personal
          // agent the caller just created is invisible in their agent list. A
          // specific-org selection excludes them (they belong to no org).
          const ownerClauses: Record<string, unknown>[] = [
            { organizationId: { in: scope.memberOrgIds } },
          ];
          // #876: the DEFAULT view (no orgRef) folded the caller's user-owned
          // agents in too, so the leak did not require filter.ownedByMe —
          // an unfiltered `agents { items }`, which is what the portal issues,
          // exposed them. Identity-scoped ⇒ dropped under impersonation.
          if (!scopedToOrg && ctx.userId && !ctx.impersonation) {
            ownerClauses.push({ ownerUserId: ctx.userId });
          }
          where = { ...filters, OR: ownerClauses };
        }
      }
      const [total, items] = await Promise.all([
        ctx.db.agent.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.agent.findMany({
              where,
              include: AGENT_INCLUDE,
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              skip,
              take,
            }),
      ]);
      return { items, total };
    },

    agentAIConfig: async (_: unknown, { agentRef }: { agentRef: string }, ctx: Context) => {
      if (!ctx.userId) throw unauthenticatedError();
      // 007-entity-id-or-urn: agentRef may be ID, bare URN, or prefixed URN.
      // #1944: through the read gate first, so an unreadable Agent answers as
      // absent; the key read itself stays owner/org-ADMIN only, below.
      const agent = await resolveReadableAgentRef(ctx, agentRef);
      const resolvedAgentId = agent.id;
      // Org ADMIN on the agent's org can read the decrypted key.
      await requireOwnerOrOrgRole(ctx, agent, 'ADMIN');
      // 036-ai-service-config: registry-backed — the Agent's 'default'
      // config (single-entity contract preserved; no resolution walk).
      const config = await ctx.db.aiServiceConfig.findFirst({
        where: { agentId: resolvedAgentId, name: DEFAULT_AI_CONFIG_NAME },
      });
      if (!config?.apiKeyEncrypted) return null;
      return {
        provider: config.provider,
        apiKey: decryptToken(config.apiKeyEncrypted),
        model: config.model,
      };
    },

    // ── 036-ai-service-config ─────────────────────────────────────────

    // #473 — the uniform single-config read. AiServiceConfig is the one
    // URN-less entity (ref = ID only, matching resolveUrn / effectiveAccess
    // dispatch). Masked (no key material); auth mirrors the list gate:
    // platform ADMIN/OWNER for HADRON_SERVER-owned rows, org ADMIN of the
    // owning org otherwise.
    aiServiceConfig: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      if (!ctx.userId && !isPlatformAdmin(ctx)) throw unauthenticatedError();
      // #3857: an `hrn:aiconf:` URN takes the concealing path (V63); a bare id
      // keeps the posture below.
      if (isAiConfigUrnRef(ref)) {
        const found = await readAiServiceConfigByUrn(ctx, ref);
        return found ? toGqlAiServiceConfig(found) : null;
      }
      const config = await ctx.db.aiServiceConfig.findUnique({ where: { id: ref } });
      if (!config) return null;
      try {
        const owner = aiConfigOwnerOf(config);
        await requireAiConfigOwnerAdmin(ctx, owner.ownerType, owner.ownerId);
        return toGqlAiServiceConfig(config);
      } catch (e) {
        rethrowAiConfigTyped(e);
      }
    },

    // #473 — paginated; filter carries the owner. Omitted filter = the
    // platform ADMIN/OWNER cross-owner view of every config.
    aiServiceConfigs: async (
      _: unknown,
      {
        filter,
        limit,
        offset,
      }: {
        filter?: { ownerType: AiConfigOwnerType; ownerRef: string } | null;
        limit?: number | null;
        offset?: number | null;
      },
      ctx: Context,
    ) => {
      if (!ctx.userId && !isPlatformAdmin(ctx)) throw unauthenticatedError();
      try {
        let ownerWhere: Record<string, string> = {};
        if (filter) {
          ({ ownerWhere } = await requireAiConfigOwnerAdmin(ctx, filter.ownerType, filter.ownerRef));
        } else if (!isPlatformAdmin(ctx)) {
          // No owner filter = the cross-owner ops view — platform staff only.
          throw forbiddenError();
        }
        const take = clampListTake(limit);
        const skip = Math.max(0, offset ?? 0);
        const [total, configs] = await Promise.all([
          ctx.db.aiServiceConfig.count({ where: ownerWhere }),
          take === 0
            ? Promise.resolve([])
            : ctx.db.aiServiceConfig.findMany({
                where: ownerWhere,
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
                skip,
                take,
              }),
        ]);
        return { items: configs.map(toGqlAiServiceConfig), total };
      } catch (e) {
        rethrowAiConfigTyped(e);
      }
    },

    resolveAIConfig: async (
      _: unknown,
      { name, appRef, agentRef, chatId }: { name?: string | null; appRef?: string | null; agentRef?: string | null; chatId?: string | null },
      ctx: Context,
    ) => {
      try {
        // Resolve refs (007 ID-or-URN). The named App has its own auth gate;
        // an unrelated Agent's org cannot authorize its decrypted key.
        let resolvedAppId: string | null = null;
        let resolvedAgentId: string | null = null;
        let effectiveOrgId: string | null = null;
        let userOwnedAgent = false;
        let personalAgentOwnerId: string | null = null;
        let appOwnerUserId: string | null = null;
        if (appRef) {
          const { id } = await resolveAppRef(ctx.db, appRef);
          resolvedAppId = id;
          const app = await ctx.db.app.findUniqueOrThrow({ where: { id } });
          effectiveOrgId = app.organizationId;
          appOwnerUserId = app.ownerUserId;
          // The same owner-aware gate protects appAIConfig's decrypted key.
          await requireOwnerOrOrgRole(ctx, app, 'ADMIN');
        }
        if (agentRef) {
          // #1944: with no App named, the Agent goes through the read gate, so
          // one the caller can't read answers as absent; the owner/org gates
          // below still apply. With an App named, the App ADMIN gate above and
          // the installation check below are the authority: an App's admin
          // legitimately resolves an Agent installed from another org that
          // they can't read directly, so the read gate must not run there.
          // (Whether an App admin may tell absent from not-installed is
          // #1946's open question.)
          const agent = resolvedAppId
            ? await ctx.db.agent.findUniqueOrThrow({ where: { id: (await resolveAgentRef(ctx.db, agentRef)).id } })
            : await resolveReadableAgentRef(ctx, agentRef);
          const { id } = agent;
          resolvedAgentId = id;
          // #1946 (Atilla's P2 on #1955): with an App named, "not installed
          // here" is decided BEFORE any Agent-specific denial below (the
          // personal-Agent owner gate), so a foreign Agent answers exactly as
          // an absent one (ruling A).
          if (resolvedAppId && !(await isAgentInstalledAndLicensed(ctx.db, resolvedAppId, id))) {
            throw new AgentNotFoundError(agentRef);
          }
          userOwnedAgent = agent.ownerUserId !== null;
          personalAgentOwnerId = agent.ownerUserId;
          if (userOwnedAgent) {
            // A personal Agent is strictly owner-only, even for platform
            // admins and impersonated sessions (spec 047).
            await requireOwnerOrOrgRole(ctx, agent, 'ADMIN');
          }
          // #5075: a person's App takes no organization from the Agent's publisher (cor:dmo:170:05).
          if (!effectiveOrgId && appOwnerUserId === null) {
            effectiveOrgId = agent.organizationId;
          }
        }
        // #1946 (ruling A): with an App named, an Agent not installed in it
        // answers exactly as an absent one — one answer, no id.
        if (resolvedAppId && resolvedAgentId && !(await isAgentInstalledAndLicensed(ctx.db, resolvedAppId, resolvedAgentId))) {
          throw new AgentNotFoundError(agentRef!);
        }
        // A user-owned App's config is eligible only when it belongs to the
        // same owner as the named personal Agent. Otherwise naming another
        // user's App would turn the Agent-owner gate into a cross-user decrypt.
        if (userOwnedAgent && resolvedAppId && !effectiveOrgId && appOwnerUserId !== personalAgentOwnerId) {
          throw forbiddenError();
        }
        // Privileged surface (decrypted key): org ADMIN of the effective
        // org — same gate as the legacy agentAIConfig/appAIConfig queries
        // this supersedes. Without app/agent context, platform admin only.
        if (!resolvedAppId) {
          if (effectiveOrgId) {
            await requireOrgRole(ctx, effectiveOrgId, 'ADMIN');
          } else if (!userOwnedAgent && !isPlatformAdmin(ctx)) {
            throw forbiddenError();
          }
        }
        // #3957 (cor:dmo:050:10): with a chat of this App, its stored choice, else the App's chatbot config, else
        // the walk below, unchanged. A pin that is gone, foreign or disabled is skipped as if unset.
        const pinned = chatId
          ? await pinnedConfigFor(ctx.db, resolvedAppId, await storedChatAiConfigChoice(ctx, chatId, resolvedAppId))
          : null;
        const resolved: { config: typeof pinned & object; ownerType: 'APP' | 'AGENT' | 'ORGANIZATION' | 'HADRON_SERVER' } = pinned
          ? { config: pinned, ownerType: 'APP' }
          // With a chat, the fallback is the well-known `default` walk whatever name the caller sent (cor:dmo:050:10).
          : await resolveAiConfigWithFallback(ctx.db, chatId ? DEFAULT_AI_CONFIG_NAME : name ?? null, {
              appId: resolvedAppId,
              agentId: resolvedAgentId,
              organizationId: effectiveOrgId,
            });
        const { config, ownerType } = resolved;
        // Decide credential access from the selected source, not the install's
        // manager. An authorized installation can still resolve its identity.
        const discloseKey = await canManageResolvedConfig(ctx, config, agentRef);
        // #5075 backstop (defense in depth, unreachable while the walk is right): a person's App never answers from the
        // organization level, and from the platform level only while charging and the credit gate are both on (#5025,
        // Billing A8; the walk's own predicate, creditGateActive). The walk (aiConfigTenantFor) is the rule; this keeps the
        // one query that decrypts keys from handing back such a row if the walk ever regresses. A platform row admitted here
        // stays masked: discloseKey above needs whoever manages the platform configuration (a platform admin).
        if (appOwnerUserId !== null && (ownerType === 'ORGANIZATION' || (ownerType === 'HADRON_SERVER' && !creditGateActive()))) {
          throw new NoAiConfigAvailableError(name ?? DEFAULT_AI_CONFIG_NAME, 'this context');
        }
        if (discloseKey && !config.apiKeyEncrypted) {
          // Resolvable but unusable: a config without a key cannot back an
          // LLM call (spec 036 edge case — name the config + level, never
          // key material).
          throw new NoAiConfigAvailableError(
            config.name,
            `this context — config '${config.name}' at the ${ownerType} level has no API key stored`,
          );
        }
        return {
          configId: config.id,
          name: config.name,
          ownerType,
          provider: config.provider,
          model: config.model,
          apiKey: discloseKey ? decryptToken(config.apiKeyEncrypted!) : null,
          params: discloseKey ? config.params ?? null : null,
          // Match the picker: provider defaults are public, custom routes are not.
          effectiveEndpoint: discloseKey || !config.endpoint ? effectiveEndpoint(config) : null,
          effectiveApiStyle: effectiveApiStyle(config),
        };
      } catch (e) {
        rethrowAiConfigTyped(e);
      }
    },

    aiProviderEndpoints: async (_: unknown, { provider }: { provider: string }) =>
      (Object.hasOwn(AI_PROVIDER_ENDPOINTS, provider)
        ? AI_PROVIDER_ENDPOINTS[provider as keyof typeof AI_PROVIDER_ENDPOINTS]
        : []
      ).map((e) => ({ ...e })),

    resolveAiServiceConfigs: async (
      _: unknown,
      { appRef, agentRef }: { appRef?: string | null; agentRef?: string | null },
      ctx: Context,
    ) => {
      try {
        // 007-entity-id-or-urn: appRef/agentRef may be ID or URN. A ref that
        // doesn't resolve to a row simply contributes nothing to the walk.
        const resolvedAppId = appRef ? (await resolveAppRef(ctx.db, appRef)).id : null;
        // Masked picker: ALL App members may list the configs their chat
        // context can resolve (not just org admins — no key material leaves).
        // #1946: the App gate runs BEFORE the Agent is resolved, and for an App
        // member "not installed in this App" answers exactly as "no such Agent"
        // (Holger's ruling A, team chat #11863): one answer, no id.
        await requireAiConfigPickerAccess(ctx, resolvedAppId, null);
        let resolvedAgentId: string | null = null;
        if (agentRef) {
          resolvedAgentId = (await resolveAgentRef(ctx.db, agentRef)).id;
          if (!isPlatformAdmin(ctx) && !(await isAgentInstalledAndLicensed(ctx.db, resolvedAppId!, resolvedAgentId))) {
            throw new AgentNotFoundError(agentRef);
          }
        }
        const resolved = await resolveAiConfigs(ctx.db, {
          appId: resolvedAppId,
          agentId: resolvedAgentId,
        });
        return await Promise.all(resolved.map(async ({ config }) => {
          const masked = toGqlAiServiceConfigForPicker(config);
          return await canManageResolvedConfig(ctx, config)
            ? masked
            : { ...masked, params: null, apiKeyPreview: null };
        }));
      } catch (e) {
        rethrowAiConfigTyped(e);
      }
    },

    myAgentSubscriptions: async (_: unknown, __: unknown, ctx: Context) => {
      const scope = myAgentSubscriptionScope(ctx);
      if (!scope) return [];
      return ctx.db.agentSubscription.findMany(scope);
    },

    // #2213 S2: `myAgentSubscriptions` as a page — the same rows and order, with the real total.
    myAgentSubscriptionsPage: async (
      _: unknown,
      args: { limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => {
      const scope = myAgentSubscriptionScope(ctx);
      if (!scope) return { items: [], total: 0, hasMore: false };
      const { where, orderBy } = scope;
      const { take, skip } = pageArgs(args);
      const [total, items] = await ctx.db.$transaction([
        ctx.db.agentSubscription.count({ where }),
        ctx.db.agentSubscription.findMany({ where, orderBy, take, skip }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return pageEnvelope(items, total, skip);
    },

    // 005-agent-subscription FR-022: list all AgentSubscriptions to an Agent.
    // Authorized for ADMIN/OWNER of the Agent's owning org.
    agentSubscriptions: async (
      _: unknown,
      { agentRef }: { agentRef: string },
      ctx: Context,
    ) => {
      return ctx.db.agentSubscription.findMany(await agentSubscriptionScope(ctx, agentRef));
    },

    // #2213 S2: `agentSubscriptions` as a page — the same gate, rows and order, with the real total.
    agentSubscriptionsPage: async (
      _: unknown,
      args: { agentRef: string; limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => {
      const { where, orderBy } = await agentSubscriptionScope(ctx, args.agentRef);
      const { take, skip } = pageArgs(args);
      const [total, items] = await ctx.db.$transaction([
        ctx.db.agentSubscription.count({ where }),
        ctx.db.agentSubscription.findMany({ where, orderBy, take, skip }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return pageEnvelope(items, total, skip);
    },

};
