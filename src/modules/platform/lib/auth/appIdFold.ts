/**
 * #6153 (S4): the App fold, moved here from `core/mcp/access-control.ts` with its text unchanged. Which memories, at
 * which level, a caller reaches through the Apps it takes part in. `core`'s gate asks it through its register of access
 * rules (`core/needs.ts`, "Who may read or write a memory", the rule `appIdReach`), filled by `platform`'s record
 * (`./memoryAccessRules.ts`); `platform`'s own readers (the system record audience, the App memory scope) import it here.
 * The calls it makes inside `platform` (read grants, the App's own memory, participation) stay direct calls, as before.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { personalOrgAgentTextBatch } from './personalOrgAgentInstall.js';
import { loadAppInstallationPage } from '../appInstallations.js';
import { participantAppIds, participantAppWhere, userOwnedTeamSpaceIdsForMember } from './appParticipation.js';
import { isPlatformAdmin } from '../../../auth/lib/auth/platformRole.js';
import { activeAgentInstallLicenseIds, activeAgentInstallLicenseIdsAcross, isGrantedAgentMemoryRole } from '../appAgent.js';
import { resolveUserApps } from '../../../auth/auth/user-app-resolution.js';
import { independentUserItemAccess } from '../../../core/lib/auth/independentUserItemAccess.js';
import { cappedLinkLevel, type LinkCapMemory } from './agentMemoryLinkCap.js';
import type { MembershipReads } from '../../../auth/lib/auth/liveMemberships.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { isPureAppKeyShape } from '../../../auth/lib/auth/pureAppKeyShape.js';
import { grantReadReachFor } from '../grants/readGrant.js';
import { ownAppMemoryIds } from '../appOwnMemory.js';
import { appTenantRowFilter, isAppScopedRowOf } from '../../../core/lib/auth/appIdTenant.js';

// ---------------------------------------------------------------------------
// Shared fold algorithm
// ---------------------------------------------------------------------------

/**
 * Fold an Agent's system memory + memoryItems into an effective
 * `memoryId → READ_ONLY|READ_WRITE` map.
 *
 * After 008-agent-installation:
 *   - System memory: always READ_ONLY from an App context (DEVELOP-from-App
 *     is gone). The Agent ownership surface is the only path to edit it.
 *   - Knowledge memoryItems: governed by AgentMemoryItem.role
 *     (read | read-write); no AppAgent-level cap exists.
 */
type AgentLike = {
  systemMemoryId?: string | null;
  memoryItems: Array<{ memoryId: string; role?: 'read' | 'read-write' | string | null }>;
};

export function foldAgentIntoAccessMap(agent: AgentLike): Map<string, string> {
  const access = new Map<string, string>();

  const systemMemoryId = agent.systemMemoryId ?? null;
  if (systemMemoryId) {
    access.set(systemMemoryId, 'READ_ONLY');
  }

  for (const item of agent.memoryItems) {
    const agentRole = item.role ?? 'read';
    // The persisted column is a free string. A malformed legacy value is no
    // grant at all; mapping it to READ_ONLY would make invalid rows readable.
    if (!isGrantedAgentMemoryRole(agentRole)) continue;
    const effective = agentRole === 'read-write' ? 'READ_WRITE' : 'READ_ONLY';
    const existing = access.get(item.memoryId);
    if (!existing || effective === 'READ_WRITE') {
      access.set(item.memoryId, effective);
    }
  }

  return access;
}

// ---------------------------------------------------------------------------
// App-keyed resolver
// ---------------------------------------------------------------------------

/**
 * Memory access for an App principal — reads the App's primary installed
 * Agent (via the `app_agents` join from 023-app-shape Phase 2b), then folds
 * that Agent's system memory + memoryItems into the access map. #1003 adds
 * the App's own TEAM SPACE on top (see {@link getAppTeamSpaceAccess}).
 *
 * "Primary" is the first installed Agent (ordered by AppAgent.createdAt).
 * Multi-Agent dispatch — where the URN in the request selects which
 * installed Agent to evaluate — is the US1 work; this legacy path keeps
 * single-Agent semantics until then.
 *
 * The Agent path requires a live App, Agent, and install license.
 */
/** #2190: which installed Agent put a memory into an App's access map, and whether as its system memory. */
export type AgentProvenance = { agentId: string; system: boolean };

type AppMemoryAccessOptions = {
  includeTeamSpace?: boolean;
  /** #3233: runs obtain system definitions through the shared all-install own-definition fold instead. */
  includeSystemMemories?: boolean;
  callerUserId?: string | null;
  allAgents?: boolean;
  memberAdmitted?: boolean;
  /**
   * Userless principals, including App keys and AppRuns, receive no item-derived authority.
   * Default (#3292): when omitted, `getAppMemoryAccess` uses `!callerUserId`. An explicit value is an
   * INTERNAL-ONLY, trusted low-level seam (#3354): an explicit `false` without `callerUserId` keeps the
   * pre-#3292 uncapped item fold. No production caller passes it (the principal path passes `!principal.userId`),
   * and new callers must not: an item is a limit, never a grant (cor:dmo:050:09).
   */
  credentialOnly?: boolean;
  /** #2190: filled, per memory, with the Agents whose fold granted it (install order). */
  provenance?: Map<string, AgentProvenance[]>;
};
/** #3326: given the item memory ids about to be judged, the user's own level for those ids (absent = none). */
type ItemUserAccessLoader = (candidateIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;

/** Direct authority callers default to credential-only without a user; known users receive the independent item ceiling. */
export async function getAppMemoryAccess(
  db: PrismaClient,
  appId: string,
  opts: AppMemoryAccessOptions & { loadItemUserAccess?: ItemUserAccessLoader } = {},
): Promise<Map<string, string>> {
  const loadItemUserAccess = opts.loadItemUserAccess ?? (opts.callerUserId
    ? (candidateIds: readonly string[]) => independentUserItemAccess(db, opts.callerUserId!, candidateIds)
    : undefined);
  return buildAppMemoryMap(db, appId, { ...opts, credentialOnly: opts.credentialOnly ?? !opts.callerUserId }, loadItemUserAccess);
}

/** Candidate/provenance inventory only: callers must independently authorize every returned memory. */
export async function getAppMemoryCandidates(
  db: PrismaClient,
  appId: string,
  opts: AppMemoryAccessOptions = {},
): Promise<Map<string, string>> {
  return buildAppMemoryMap(db, appId, opts);
}

async function buildAppMemoryMap(
  db: PrismaClient,
  appId: string,
  opts: AppMemoryAccessOptions,
  loadItemUserAccess?: ItemUserAccessLoader,
): Promise<Map<string, string>> {
  const { apps, installations } = await loadAppInstallationPage(db, appId, true);
  const app = apps[0];
  if (!app || app.deletedAt || app.uninstalledAt || app.organization?.deletedAt) return new Map();
  // Primary-only callers retain the oldest physical row, even when its
  // Agent is dead. Filtering it away must not silently promote another row.
  const primaryAgentId = app.appAgents[0]?.agentId;
  const selected = opts.allAgents ? installations : installations.filter(row =>
    row.installationKind === 'ROW' && row.agentId === primaryAgentId);
  const agents = selected.map(row => ({ ...row.agent, memoryItems: row.agent.memoryItems ?? [] }));
  const appInstalls = agents.map(agent=>({agent}));
  const licensedAgentIds = await activeAgentInstallLicenseIds(db, app, agents);
  // #3655: one batch for the page, not a text check per Agent.
  const texts = await personalOrgAgentTextBatch(db, agents.map(agent => ({ app, agentId: agent.id, userId: opts.callerUserId })));
  const textAdmissions = new Map(agents.map((agent, i) => [agent.id, texts[i]!] as const));
  const systemIds = agents
    .filter((agent) => licensedAgentIds.has(agent.id) && textAdmissions.get(agent.id) && agent.systemMemoryId !== null)
    .map((agent) => agent.systemMemoryId!);
  const liveSystemRows = systemIds.length
    ? await db.memory.findMany({
        where: { id: { in: systemIds }, deletedAt: null }, select: { id: true },
      })
    : [];
  const liveSystemIds = new Set(liveSystemRows.map((row) => row.id));
  // No item can contribute without a licensed live Agent carrying one. Keep
  // system/team-only reads on their existing query budget (#3048/#2608).
  // #3326: and only the memories those items name are judged, never everything the user can reach.
  const candidateItemIds = [...new Set(agents
    .filter(agent => licensedAgentIds.has(agent.id))
    .flatMap(agent => agent.memoryItems.map(item => item.memoryId)))];
  const itemUserAccess = loadItemUserAccess
    ? (candidateItemIds.length > 0 ? await loadItemUserAccess(candidateItemIds) : new Map<string, string>())
    : undefined;
  const access = new Map<string, string>();
  for (const install of appInstalls) {
    const agentAccess = getPrimaryAgentAccess(
      { ...app, appAgents: [install] }, licensedAgentIds, opts.includeSystemMemories === false ? new Set<string>() : liveSystemIds,
      // #1376 (R201): an item is a limit, never a grant, so a credential-only principal gets none of its Agent's items.
      !opts.credentialOnly, itemUserAccess,
    );
    for (const [memoryId, level] of agentAccess) {
      if (level === 'READ_WRITE' || !access.has(memoryId)) access.set(memoryId, level);
      if (opts.provenance && install.agent) {
        const list = opts.provenance.get(memoryId) ?? [];
        list.push({ agentId: install.agent.id, system: memoryId === install.agent.systemMemoryId });
        opts.provenance.set(memoryId, list);
      }
    }
  }

  // ── #1003: the App's OWN team space ─────────────────────────────────────
  // Folded in AFTER, and independently of, the agent walk above — the team
  // space belongs to the App, not to any installed Agent, so neither an
  // uninstalled/soft-deleted primary Agent nor a lapsed cross-org grant on
  // someone else's Agent is a reason to withhold an App's own memory. Never
  // downgrades a level the agent path already granted.
  //
  // `includeTeamSpace: false` is the session-isolation opt-out — see the
  // caller in getMemoryAccess. Default ON, because every OTHER caller of this
  // function is a non-session principal that should see the team space.
  if (opts.includeTeamSpace ?? true) {
    for (const [memoryId, level] of await getAppTeamSpaceAccess(
      db,
      app,
      opts.callerUserId ?? null,
      opts.memberAdmitted ?? false,
    )) {
      if (!access.has(memoryId)) access.set(memoryId, level);
    }
  }

  return access;
}

/** The App row both halves of {@link getAppMemoryAccess} read, loaded once. */
type AppAccessRow = {
  id: string;
  organizationId: string | null;
  ownerUserId: string | null;
  deletedAt: Date | null;
  uninstalledAt: Date | null;
  appAgents: Array<{
    agent: {
      id: string;
      organizationId: string | null;
      ownerUserId: string | null;
      systemMemoryId: string | null;
      deletedAt: Date | null;
      memoryItems: Array<{
        memoryId: string;
        role: string | null;
        memory: (LinkCapMemory & { workerOf: Array<{ id: string }> }) | null;
      }>;
    } | null;
  }>;
};

/**
 * The App's TEAM SPACE — the app-class memory hosting `chats:team` and the
 * `worklog` ledger — as a `memoryId → READ_ONLY` map (#1003).
 *
 * `getAppMemoryAccess` historically reached memories only by walking the App's
 * **Agents**, so it never saw a row linked by `Memory.appId` — which
 * `chk_memory_class_app_id` makes REQUIRED for `class='app'`. The team space is
 * exactly such a row, so a team's own App members could not read the memory
 * hosting their team chat: `canReadMemory` fell through to this map and
 * `hadron_get_node` answered the no-existence-oracle `Memory not found`. Only a
 * global ADMIN got through, via the bypass that sits above the map check — which
 * is why the gap first read as enumeration-only (#990 item 3).
 *
 * FOUR shapes of app-class row can carry this App's `appId`, and the selector
 * has to admit the first two while excluding the last two:
 *
 *   | Kind                  | sharedMemoryOfAgentId | userMemoryOfAgentId | workerOf |
 *   |-----------------------|-----------------------|---------------------|----------|
 *   | Team space (adopted)  | set                   | null                | none     |
 *   | Team space (legacy)   | null                  | null                | none     |
 *   | Worker working memory | null                  | null                | one      |
 *   | Session memory        | null                  | SET                 | none     |
 *
 *   - `appId + class='app'` is the base: it catches ADOPTED and LEGACY team
 *     spaces alike. Keying on `sharedMemoryOfAgentId: { not: null }` instead
 *     would miss the pre-#723 unkeyed rows `sharedMemoryAdoption.ts` exists to
 *     find — leaving those Apps with the very symptom this fixes.
 *   - `workerOf: { none: {} }` excludes a Worker's casting-scoped working memory
 *     (#974) — the idiom `locateWorklogRoot` and the `App.sharedMemory` field
 *     resolver already use for this distinction, kept in lockstep with both.
 *     Their memory audience is the holder and App managers (cor:acl:010:01),
 *     not ordinary App participants; their Worker fields have a separate gate.
 *   - `userMemoryOfAgentId: null` excludes SESSION memories — the anonymous
 *     scratch memory and the app-user memory `startAgentSession` provisions,
 *     which reuse `class='app'` for the App's bucket of records-through-an-agent.
 *     Those are reachable ONLY through a session binding (`sessionScopedMemoryIds`),
 *     and that module's contract states this map "excludes per-user memories
 *     entirely". Admitting them would hand every App member every anonymous
 *     end-user session — breaking the #934/#967 narrow-never-grant isolation.
 *     Legacy team spaces are safely on the null side: the pre-#723 mint set
 *     `userId: null` and never touched this column.
 *
 * This fold stays READ_ONLY for pure App keys. getMemoryAccess upgrades these
 * rows for human App participants, whose generic node-write audience now
 * matches their read audience. Team chat and worklog still use their own gates.
 */
async function getAppTeamSpaceAccess(
  db: PrismaClient,
  // Only the App's identity and ownership are read, so the type is narrowed to
  // those two fields (#1196): `participantTeamSpaceFolds` calls this WITHOUT
  // loading the App's installed agents, which only the agent-derived half needs.
  app: Pick<AppAccessRow, 'id' | 'ownerUserId' | 'organizationId'>,
  callerUserId: string | null,
  /** The caller may be admitted as an AppMember of a user-owned App (#1764): false under impersonation. */
  memberAdmitted = false,
): Promise<Map<string, string>> {
  const rows = await db.memory.findMany({
    // #1031: deliberately NOT `appTeamSpaceFilter`. That predicate answers
    // "which memory IS the team space" — an IDENTITY question that must pick
    // exactly one row, so it requires the #723 shared key and thereby excludes
    // both name-addressable createMemoryInApp memories and legacy rows.
    //
    // This is the READ-ACCESS question, and it is legitimately broader: every
    // app-class row this App owns, except the two that are scoped to somebody
    // narrower than the App (a Worker's casting memory, a per-user session).
    // A named app memory and a LEGACY team space both belong to the App and
    // both must stay readable by its members — #1003 exists because they were
    // not, and `access-control.appClassRead.test.ts` pins the legacy case.
    //
    // The two predicates are column-indistinguishable for legacy vs named rows,
    // which is exactly why they must not share a definition: over-admitting is
    // right here and wrong there.
    where: {
      // hadron-internal#92: the App's tenant too, not its id alone (one shared comparison).
      ...appTenantRowFilter(app),
      class: 'app',
      deletedAt: null,
      workerOf: { none: {} },
      userMemoryOfAgentId: null,
    },
    select: { id: true, ownerUserId: true, class: true, appId: true, userMemoryOfAgentId: true },
  });

  // The members' team-space rows, decided by the one shared rule (so liveness, owner match and shape cannot drift
  // between this fold and the point gates) and once for the whole App, not per row.
  const memberTeamSpace = memberAdmitted && callerUserId
    ? await userOwnedTeamSpaceIdsForMember(db, { userId: callerUserId }, rows)
    : new Set<string>();
  const access = new Map<string, string>();
  for (const row of rows) {
    // spec 047: a USER-owned App's team space is minted with the owner on it
    // (chat-scope.ts owner-XOR), and a user-owned memory is STRICTLY owner-only.
    // Two separate exclusions, both required:
    //
    //   1. blocker 2 (#676 review) — a row owned by someone other than this
    //      App's owner never folds into the App's map at all.
    //   2. Copilot on PR #1004 — nor does the App's OWN owner's row fold into a
    //      CO-MEMBER's map. This map IS the listing surface: hadron_list_memories
    //      re-checks canReadMemory only for the personal rows it folds in
    //      separately, so a map entry is listed as-is. Leaving it in would
    //      disclose the owner's memory name + urn to every co-member, even
    //      though canReadMemory's strict owner-only branch denies the read —
    //      the "never lean on the parent gate to protect a child's secrets"
    //      rule (#552). A caller-less principal (an App KEY, callerUserId null)
    //      acts for the App itself, whose owner exclusion 1 already matched.
    if (row.ownerUserId != null) {
      if (row.ownerUserId !== app.ownerUserId) continue;
      // #1764 (Holger "A"): the App's participants are its owner AND its members, so a member of this user-owned
      // App receives the owner's TEAM-SPACE row — and no other user-owned row (this loop selects the App's app-class
      // rows with no Worker or session shape, owned by the App's owner, which is exactly the team space).
      if (callerUserId != null && callerUserId !== row.ownerUserId && !memberTeamSpace.has(row.id)) continue;
    }
    access.set(row.id, 'READ_ONLY');
  }
  return access;
}

/**
 * The agent-derived half of {@link getAppMemoryAccess} — the App's primary
 * installed Agent's system memory + memoryItems, behind the active install
 * license. Empty when the App's primary Agent doesn't resolve.
 */
function getPrimaryAgentAccess(
  app: AppAccessRow,
  licensedAgentIds: ReadonlySet<string>,
  liveSystemIds: ReadonlySet<string>,
  /** False for a credential-only principal (#1376): the Agent's own system memory folds, its items do not. */
  itemsAdmitted: boolean,
  itemUserAccess?: ReadonlyMap<string, string>,
): Map<string, string> {
  const primary = app.appAgents[0]?.agent ?? null;
  if (!primary || primary.deletedAt) return new Map();

  // Org Apps require a live AgentOrgGrant for a foreign Agent; personal Apps
  // require their owner's live AgentSubscription for a foreign Agent. Both
  // license shapes share isLifecycleActive (008 R-2).
  if (!licensedAgentIds.has(primary.id)) {
    return new Map();
  }

  // spec 047 (blocker 2, #676 review): a USER-owned memory folds into an App's
  // access map ONLY when the App shares its owner. A user-owned memory owned by
  // someone other than the App's owner must never enter this map — otherwise an
  // App's members/keys would gain a listing grant on it (canRead/canWriteToMemory
  // strict-gate the actual read per-memory, so this is the listing-surface half).
  // Org-owned memories (ownerUserId NULL) are unaffected. The agent's system
  // memory shares the agent's owner by construction, so `primary.ownerUserId`
  // stands in for it (no extra query).
  const appOwner = app.ownerUserId;
  const foreignUserOwned = (owner: string | null | undefined): boolean =>
    owner != null && owner !== appOwner;

  const systemMemoryId = foreignUserOwned(primary.ownerUserId) ||
    !primary.systemMemoryId || !liveSystemIds.has(primary.systemMemoryId)
    ? null : primary.systemMemoryId;
  // #1376: a credential-only principal keeps only what the memory's own rule gives it: PUBLIC knowledge (cor:acl:010:01), read-only. Everything else an item names is the item acting as a grant, which it never is (cor:dmo:050:09).
  const candidateItems = itemsAdmitted ? primary.memoryItems
    : primary.memoryItems
      .filter((item) => item.memory?.class === 'knowledge' && item.memory.visibility === 'PUBLIC')
      .map((item) => ({ ...item, role: 'read' }));
  const memoryItems = candidateItems
    .filter((item) => item.memory != null &&
      // Personal/private rows remain candidates for appNodes' per-memory
      // owner + subscription gate; legacy knowledge/app holdings never do.
      (item.memory.userMemoryOfAgentId == null ||
        item.memory.class === 'personal' || item.memory.class === 'private') &&
      !(item.memory.class === 'app' && item.memory.workerOf.length > 0) &&
      // hadron-internal#96: a shared or app-class row App-scoped to this App means its id AND its tenant (the read fold's
      // comparison, #92); a row carrying this organization App's id under another organization is never reached through
      // it, whatever its class (knowledge, group or app). Personal and
      // private rows keep the id match: their own App AND Agent rule decides them at the strict gates. A group row may pass
      // this filter, but no item confers anything on it: `cappedLinkLevel` -> `independentReach` answers null for group
      // (cor:acl:010:01 R1, MemoryMembers alone), so the App's id never keys one.
      (item.memory.appId == null || (item.memory.class === 'personal' || item.memory.class === 'private'
        ? item.memory.appId === app.id
        : isAppScopedRowOf(item.memory, app))) &&
      !foreignUserOwned(item.memory.ownerUserId))
    .flatMap((item) => {
      // #1349: the item is a limit, never a grant — honoured only up to what
      // the Agent's tenant reaches in the memory on its own (cor:dmo:050:09).
      const level = cappedLinkLevel(
        { organizationId: primary.organizationId, ownerUserId: primary.ownerUserId, appId: app.id, userId: app.ownerUserId },
        item.memory!,
        item.role,
      );
      if (level === null) return [];
      // #3280 / ruling0105 A: intersect BEFORE folding so an independent
      // system/team authority path for this same memory is never removed.
      const userLevel = itemUserAccess?.get(item.memoryId);
      if (itemUserAccess && !userLevel) return [];
      const effective = itemUserAccess && userLevel !== 'READ_WRITE' ? 'READ_ONLY' : level;
      return [{ memoryId: item.memoryId, role: effective === 'READ_WRITE' ? 'read-write' : 'read' }];
    });

  return foldAgentIntoAccessMap({ systemMemoryId, memoryItems });
}

// ---------------------------------------------------------------------------
// Public API used by MCP tool handlers
// ---------------------------------------------------------------------------

/**
 * THE App-derived half of a principal's memory reach — "what does this caller
 * reach by virtue of an App?", as a `memoryId → READ_ONLY|READ_WRITE` map.
 *
 * Extracted (#1092) so the MCP gate below and the GraphQL node-content gate
 * (`getAccessibleMemoryIds`) compute an **identical** App-derived set and cannot
 * re-diverge — the same reason `getOrgReadableMemoryIds` was extracted for the
 * ORG-derived half after the 2026-06-13 Micromentor onboarding incident. Before
 * this, GraphQL enumeration had no App branch for a user principal at all: an
 * external AppMember was granted the App's memories by `Query.memory`, by
 * `appNodes` and by MCP's point read, and got nothing from `findNodes` scoped to
 * those same memories. Three surfaces yes, one no.
 *
 * The two arms are EXCLUSIVE, and deliberately so:
 *
 *   - **An active App is in focus** (`appId`) → that App alone. Spec 026 /
 *     D-2026-05-21-003: the selection focuses the request.
 *   - **No App in focus** → the union across every App the user is a member of.
 *     App identity is a focusing concern, not access control; the user's
 *     App-derived reach is bounded by their AppMember rows regardless of which
 *     App is in focus.
 *
 * #1003 (Codex P1) / #934: a PURE App-key principal bound to an active session
 * is hard-isolated to `sessionScopedMemoryIds` by `getMemoryAccess` before this
 * fold runs. This helper also excludes the team space for that shape, so direct
 * consumers cannot hand an anonymous session `chats:team` or `worklog`.
 *
 * Narrowed to the pure App-key shape (`!userId`), mirroring #934: a user
 * credential's session binding is heartbeat attribution, never a scope change,
 * so a team member's own binding must not cost them their team space.
 *
 * **Personal-free by design, and relied upon.** Nothing here folds a
 * strict-owner (`personal`/`private`) row *intentionally* — but nothing in this
 * module ENFORCES it either, because `canReadMemory` strict-gates those classes
 * ABOVE the map. A caller that consumes this map WITHOUT such a per-row check
 * (the GraphQL gate turns it straight into `memoryId IN (…)`) must apply its own
 * strict-owner filter rather than inherit the assumption.
 *
 * #1196 adds a THIRD fold on top of the two exclusive arms:
 * {@link participantTeamSpaceFolds}, the App-PARTICIPATION arms no AppMember
 * row can express. It is additive and team-space-only — see that function for
 * why widening the App list instead would have been the wrong fix.
 */
export async function getPrincipalAppMemoryAccess(
  db: PrismaClient,
  principal: {
    userId?: string | null;
    appId?: string | null;
    sessionId?: string | null;
    impersonation?: { orgId: string } | null;
    clientId?: string | null;
    appKeyId?: string | null;
    sessionBindingRefused?: boolean;
    requestSession?: { sessionId?: string; refused: boolean } | null;
    /** #7053: set only while a GraphQL query operation executes (`liveMemberships.ts`). */
    membershipReadsCache?: MembershipReads;
    roles?: readonly string[] | null;
  },
): Promise<Map<string, string>> {
  const folds: Array<{ appId: string; map: Map<string, string> }> = [];
  // #3280/#3305 / cor:dmo:050:09: neither a run nor a session gains item
  // authority through App membership. Compute the same independent-user
  // ceiling once, including when an unselected user folds several Apps.
  // #3326: per call and per memory, so overlapping candidates across several Apps are judged once and nothing
  // outlives this request: the next one reads the user's authority afresh (cor:acl:020:01).
  const independentLevels = new Map<string, Promise<string | null>>();
  const loadItemUserAccess: ItemUserAccessLoader | undefined = principal.userId
    ? async (candidateIds) => {
      const missing = candidateIds.filter(id => !independentLevels.has(id));
      if (missing.length > 0) {
        const batch = independentUserItemAccess(db, principal.userId!, missing, principal.membershipReadsCache);
        for (const id of missing) independentLevels.set(id, batch.then(levels => levels.get(id) ?? null));
      }
      const levels = await Promise.all(candidateIds.map(id => independentLevels.get(id)!));
      return new Map(candidateIds.flatMap((id, i) => levels[i] ? [[id, levels[i]!] as const] : []));
    }
    : undefined;

  if (principal.appId) {
    const sessionIsolated = Boolean(principal.sessionId) && !principal.userId;
    folds.push({
      appId: principal.appId,
      map: await getAppMemoryAccess(db, principal.appId, {
        includeTeamSpace: !sessionIsolated,
        includeSystemMemories: !isRunPrincipal(principal) && !(await platformRoleAloneInSelectedApp(db, principal)),
        callerUserId: principal.userId ?? null,
        memberAdmitted: !principal.impersonation,
        // #3278 / cor:dmo:050:09: an item never admits a userless principal, including an AppRun.
        // Runs keep installed system memories below and explicit read/write grants at their own gates.
        credentialOnly: !principal.userId,
        loadItemUserAccess,
      }),
    });
  } else if (principal.userId) {
    const apps = await resolveUserApps(principal.userId, db);
    const maps = await Promise.all(
      apps.map((app) => getAppMemoryAccess(db, app.id, {
        callerUserId: principal.userId, memberAdmitted: !principal.impersonation, loadItemUserAccess,
      })),
    );
    apps.forEach((app, i) => folds.push({ appId: app.id, map: maps[i] }));
  }

  // #1196 — the participation arms neither branch above can see. Additive, and
  // run for BOTH shapes: an App SELECTION focuses a request and never narrows
  // what its driver may read (`cor:acl:020:01`), so a user who selected App B
  // keeps the team space of App A they contribute to.
  folds.push(
    ...(await participantTeamSpaceFolds(
      db,
      principal,
      folds.map((f) => f.appId),
    )),
  );
  // #2206 case 3: and every installed, licensed Agent's own system memory of each App the user participates in.
  folds.push(...(await participantSystemMemoryFolds(db, principal)));
  // #3233 (cor:acl:010:01): a run acts through THIS App, never through an on-behalf user's other Apps.
  // Reuse #2233's licence/own-definition fold; its maps still pass admissibleFoldRows below.
  if (isRunPrincipal(principal) && principal.appId && !principal.sessionId && !principal.impersonation) {
    folds.push(...(await installedSystemMemoryFolds(db, [principal.appId])));
  }

  // #6690 (cor:acl:010:01, Decided D-2026-11-26-003): the key of an ORGANIZATION's App, acting for nobody and outside a
  // session, reads the system memory of EVERY Agent installed and licensed in it, not only the first-installed one
  // (`getAppMemoryAccess`'s primary). The one shared fold, read-only. A session-bound key, an impersonation and a run
  // are not this shape (`isPureAppKeyShape`, a run has its own arm above; a request that names a session, refused or bound, is not this shape either, as in `personalAppKeyRead`); a key that ever held `host:operate` gains
  // nothing (cor:agt:070:04, a revoked scope never reopens it); the key of a person's App follows another rule.
  if (isPureAppKeyShape(principal) && !isRunPrincipal(principal) && !principal.requestSession?.refused && !principal.requestSession?.sessionId && (await keyMayReadAllInstalledDefinitions(db, principal))) {
    folds.push(...(await installedSystemMemoryFolds(db, [principal.appId!])));
  }

  const admitted = await admissibleFoldRows(db, principal.userId ?? null, folds, !principal.impersonation);

  const access = new Map<string, string>();
  for (const { appId, map } of folds) {
    for (const [memoryId, level] of map) {
      if (!admitted.get(memoryId)?.has(appId)) continue;
      const existing = access.get(memoryId);
      // READ_WRITE wins over READ_ONLY when the same memory appears via
      // multiple App memberships (defensive — the data model makes this
      // unlikely but not impossible if a user has two roles across two
      // Apps that share a memory item).
      if (!existing || (existing === 'READ_ONLY' && level === 'READ_WRITE')) {
        access.set(memoryId, level);
      }
    }
  }
  // #5321 (cor:acl:140:02, cor:agt:010:01): what a pure App key holding grant:read, or a userless run, reads through its App's read
  // grants (READ only, judged at use). One judge, shared with the GraphQL gate; never a user's, a session's or an impersonation's
  // reach. An attachment adds nothing (cor:dmo:060:22).
  for (const id of await grantReadReachFor(db, principal)) if (!access.has(id)) access.set(id, 'READ_ONLY');
  // #5398 (cor:api:120:03): a pure App key reads its own App's shared app-class memories, READ only. The one predicate
  // (`src/modules/platform/lib/appOwnMemory.ts`); for an org App it repeats the team-space fold, for a user-owned App it is the read that
  // `admissibleFoldRows` rule 2 withholds from a credential-only principal.
  for (const id of await ownAppMemoryIds(db, principal)) if (!access.has(id)) access.set(id, 'READ_ONLY');
  return access;
}

/**
 * #1196 — the App-PARTICIPATION arms an `AppMember` row cannot express: an org
 * `CONTRIBUTOR`+ on the App's org, and the owner of a user-owned App.
 *
 * [`cor:acl:010:01`](hrn:node:hadronmemory.com:specs:cor:acl:010:01) states the
 * team space's audience as PARTICIPATION — *"an App member at any role, an org
 * `CONTRIBUTOR`+ on the App's org, or the owner of a user-owned App. A gate
 * keyed on the member row alone silently excludes the latter two"* — and names
 * *"re-keying the team space's audience off participation (e.g. onto the member
 * table alone)"* as invalidating it. Both fold arms above reach Apps through
 * `resolveUserApps`, which is `appMember.findMany` and nothing else, so both
 * of those arms were missing; and no other branch of the gate covers them,
 * because `getOrgReadableMemoryIds` is `class IN (knowledge, group)` AND
 * `appId: null`, which an app-class row can never satisfy.
 *
 * Measured before it was fixed, not inferred: an org CONTRIBUTOR who is not an
 * AppMember returned `isAppParticipant = true` and was ABSENT from
 * `getAccessibleMemoryIds` for the same App's team space. So the team-chat gate
 * was right and this one had drifted — which is why #1196's unification widens
 * the memory gate rather than narrowing the chat.
 *
 * **Team space only, and the narrowness is the point.** These principals get
 * {@link getAppTeamSpaceAccess} — the App's own app-class rows, always
 * `READ_ONLY`, with the spec-047 exclusions intact — and NOT
 * {@link getAppMemoryAccess}, whose agent-derived half can carry `READ_WRITE`
 * from an install's granted role and answers to a different audience (the
 * per-class rules). Widening the App LIST instead is the one-line version of
 * this fix and would have handed an org CONTRIBUTOR WRITE on an Agent's memory
 * items.
 *
 * **Impersonation narrows it, exactly as `isAppParticipant` narrows** (#876
 * class — `userId` is the TARGET, so an unbounded arm answers a question about
 * the target's memberships anywhere): the org arm is bounded to the support
 * session's ONE shared org, and the owner arm is denied outright because it is
 * identity-scoped and a user-owned App has no org to match.
 *
 * No platform-ADMIN arm, deliberately: `getAccessibleMemoryIds` answers that
 * principal in its own branch above the App fold, so an arm here would be
 * unreachable code carrying real risk. {@link isAppParticipant} keeps its
 * admin arm via `requireOrgRole`; the differential test between the two is
 * scoped to non-admin principals and says so.
 */
async function participantTeamSpaceFolds(
  db: PrismaClient,
  principal: { userId?: string | null; impersonation?: { orgId: string } | null },
  alreadyFolded: string[],
): Promise<Array<{ appId: string; map: Map<string, string> }>> {
  const userId = principal.userId;
  // No user identity: a pure App-key (or anonymous) principal has no
  // participation to derive. This is also what keeps the session-isolated
  // shape out — it is `appId + sessionId + !userId` by definition.
  if (!userId) return [];

  // The shared SET form of the audience (`participantAppIds`), so this fold and
  // `chatLocFilter` cannot drift into two spellings of one rule — which is the
  // defect class #1196 exists to remove, not to add a third instance of.
  const ids = (await participantAppIds(db, principal))
    // An App already folded by a branch above keeps that branch's (possibly
    // wider) map; re-folding it team-space-only could not add anything and
    // would only make the max-merge below do redundant work.
    .filter((id) => !alreadyFolded.includes(id));
  if (ids.length === 0) return [];

  const apps = await db.app.findMany({ where: { id: { in: ids } }, select: { id: true, ownerUserId: true, organizationId: true } });
  const maps = await Promise.all(apps.map((app) => getAppTeamSpaceAccess(db, app, userId, !principal.impersonation)));
  return apps.map((app, i) => ({ appId: app.id, map: maps[i] }));
}

/**
 * #6715 (QMT A, QMX A; cor:dmo:050:13; ruling on #7039, comment 7782280237): is this a platform ADMIN/OWNER, acting as a
 * user, whose selected App they take no part in as the person they are? The MCP pins (`hadron_start_session`'s `app`
 * and worker bind, `adoptAppFromSession`, `adoptAppFromWorker`) admit a caller `isAppParticipant` admits, which counts
 * the platform role as a participant of every organization's App; the role opens no Agent's instructions, so for such
 * a caller the selected App's fold carries no system memory. Participation is the shared set
 * ({@link participantAppWhere}: a member, an org CONTRIBUTOR or higher, a user-owned App's owner), which never reads the
 * platform role, as {@link participantSystemMemoryFolds} judges it. Anyone without the role: false, at no cost, so no
 * other caller's answer moves. A manager of the Agent reads its instructions through `definitionManagers` instead.
 */
async function platformRoleAloneInSelectedApp(
  db: PrismaClient,
  principal: { userId?: string | null; appId?: string | null; roles?: readonly string[] | null; impersonation?: { orgId: string } | null },
): Promise<boolean> {
  if (!principal.userId || !principal.appId || !isPlatformAdmin({ roles: principal.roles as Parameters<typeof isPlatformAdmin>[0]['roles'] })) return false;
  const where = await participantAppWhere(db, principal, { includeMemberships: true });
  if (!where) return true;
  return !(await db.app.findFirst({ where: { AND: [where, { id: principal.appId }] }, select: { id: true } }));
}

/**
 * #2206 case 3 (cor:acl:010:01, the `system` row; Vera 6319156558): an App's participants read, through that App,
 * the system memory of EVERY Agent installed and licensed in it, read-only. {@link getAppMemoryAccess} folds only the
 * first-installed Agent (its items carry roles, and `appNodes` alone widens to every install), so a member driving a
 * worker cast on a second installed Agent could not read that Agent's definition, and an org CONTRIBUTOR who is no
 * member reached none of them. Each pointer must name the Agent's own definition (class, not an install, same tenant).
 *
 * System memories only: an Agent's item memories keep their install-role audience, and nothing here writes. Only the
 * user acting as themselves: no user (an App key, a session-isolated principal) and an AppRun do not derive user
 * participation. #3233 calls the shared installed-system fold separately for the run's own App. Participation is the shared set ({@link participantAppIds}:
 * members, org CONTRIBUTOR+, a user-owned App's owner, bounded under impersonation), over live, installed Apps; a
 * soft-deleted Agent, an unlicensed install or a soft-deleted memory grants nothing. {@link admissibleFoldRows} then
 * applies the shared row rules (a user-owned Agent's memory stays its owner's).
 */
export async function participantSystemMemoryFolds(
  db: PrismaClient,
  principal: { userId?: string | null; impersonation?: { orgId: string } | null; clientId?: string | null },
): Promise<Array<{ appId: string; map: Map<string, string> }>> {
  if (!principal.userId || isRunPrincipal(principal)) return [];
  const ids = await participantAppIds(db, principal, { includeMemberships: true });
  return installedSystemMemoryFolds(db, ids, principal.userId);
}

/**
 * #6690: may this pure App key read every installed Agent's definition? Only the key of an organization's live,
 * installed App that never held `host:operate`. Judged at the database on every call, never from the auth context.
 * #7051 asks the same question for a chat turn (`appKeyMayTakeChatTurns`): one predicate, so the two cannot drift.
 */
export async function keyMayReadAllInstalledDefinitions(
  db: PrismaClient,
  principal: { appId?: string | null; appKeyId?: string | null },
): Promise<boolean> {
  if (!principal.appId || !principal.appKeyId) return false; // fail closed: no key id, no way to tell a host key
  const app = await db.app.findUnique({ where: { id: principal.appId }, select: { organizationId: true, deletedAt: true, uninstalledAt: true } });
  if (!app || app.deletedAt || app.uninstalledAt || !app.organizationId) return false;
  if (await db.appKeyScope.findFirst({ where: { appKeyId: principal.appKeyId, scope: 'host:operate' }, select: { id: true } })) return false;
  return true;
}

/** #2233/#3233: one licence + own-definition policy for participant and run system-memory reads. */
async function installedSystemMemoryFolds(
  db: PrismaClient,
  ids: string[],
  userId?: string | null,
): Promise<Array<{ appId: string; map: Map<string, string> }>> {
  if (ids.length === 0) return [];
  const page = await loadAppInstallationPage(db, ids);
  const apps = page.apps.filter(app => !app.deletedAt && !app.uninstalledAt);
  const installations = page.installations;
  const byApp = apps.map(app => ({ app, agents: installations.filter(row=>row.appId===app.id).map(row=>row.agent) }));
  // #3655: one text batch across every App of the fold, not a check per (App, Agent).
  const checks = byApp.flatMap(({ app, agents }) => agents.map(agent => ({ app, agentId: agent.id, userId })));
  const texts = await personalOrgAgentTextBatch(db, checks);
  const textAdmitted = new Set(checks.flatMap((check, i) => texts[i] ? [`${check.app.id}:${check.agentId}`] : []));
  // #3655 (Dorian P2-1 on #3681): and one licence batch across every App, not activeAgentInstallLicenseIds per App.
  const licensedByApp = await activeAgentInstallLicenseIdsAcross(db, byApp);
  const perApp = byApp.map(({ app, agents }, i) => ({
    appId: app.id,
    agents: agents.filter((a) => licensedByApp[i].has(a.id) && textAdmitted.has(`${app.id}:${a.id}`) && a.systemMemoryId !== null),
  }));
  const wanted = [...new Set(perApp.flatMap((p) => p.agents.map((a) => a.systemMemoryId!)))];
  if (wanted.length === 0) return [];
  // The pointer must name the Agent's OWN definition (Xan on #2233): a live, non-install system row of the Agent's
  // exact tenant, the invariant systemMemoryReadGrants and getManagedSystemMemoryIds keep. A retained mismatched
  // pointer (another class, another tenant, an install memory) contributes nothing.
  const rows = new Map((await db.memory.findMany({
    where: { id: { in: wanted }, deletedAt: null, class: 'system', isInstallMemory: false },
    select: { id: true, organizationId: true, ownerUserId: true },
  })).map((m) => [m.id, m]));
  const isOwnDefinition = (a: { systemMemoryId: string | null; organizationId: string | null; ownerUserId: string | null }) => {
    const m = rows.get(a.systemMemoryId!);
    return m !== undefined && m.organizationId === a.organizationId && m.ownerUserId === a.ownerUserId;
  };
  return perApp
    .map(({ appId, agents }) => ({ appId, map: new Map(agents.filter(isOwnDefinition).map((a) => [a.systemMemoryId!, 'READ_ONLY'] as [string, string])) }))
    .filter(({ map }) => map.size > 0);
}

/**
 * The two rules a folded row must satisfy to stay in a principal's App-derived
 * reach — applied here, in the SHARED predicate, so both gates that consume it
 * enforce them identically (PR #1102 review: @codex P1 + @copilot).
 *
 * Returns `memoryId → set of App ids that may contribute it`, resolved in ONE
 * query for every fold rather than one per App.
 *
 * **1. App scope.** An Agent's `memoryItems` are GLOBAL to the Agent, so an
 * Agent installed in Apps A and B carries BOTH Apps' app-scoped rows. Folding
 * B's install therefore yielded A's App-internal memories, and a B-only member
 * enumerated them. `appNodes` filters this downstream and says so
 * (`resolvers.query.node.ts`, "THIS App's memories only"); doing it here instead
 * means the MCP gate gets the same correction, rather than GraphQL alone —
 * fixing it on one side would have re-created a parity break inside the change
 * that exists to remove one. A row with `appId IS NULL` (an ordinary org
 * knowledge memory the Agent carries) is App-agnostic and always admissible.
 * This is the enumeration half of #1097.
 *
 * **2. Spec-047 strict ownership.** `ownerUserId` is a SECOND owner axis,
 * orthogonal to `class`: `canReadMemory` and `canWriteToMemory` enforce it
 * without an ADMIN, org or App path (except a Worker's current holder). But
 * `getPrimaryAgentAccess` drops a user-owned row only when its owner differs
 * from the APP's owner — it takes no caller into account at all — so a
 * user-owned App's OWNER's memories folded in for every member. An App-key
 * principal (no `userId`) never matches an owner, and is denied by the point
 * gates for exactly that reason, so it is denied here too.
 *
 * **3. Legacy per-user holdings.** A `userMemoryOfAgentId` pointer confines
 * a row to its creating user even when its class is knowledge and its
 * visibility column is PUBLIC. An App-derived fold never grants that user.
 *
 * **4. Strict-owner classes.** `personal`/`private` never enter an App-derived
 * map. Their identity, selected-App and subscription checks live in the
 * canonical per-memory gate; discovery callers consume this map directly and
 * cannot safely reproduce those checks. `hadron_list_memories` folds the
 * caller's own strict-owner rows in separately through that gate.
 */
async function admissibleFoldRows(
  db: PrismaClient,
  callerUserId: string | null,
  folds: Array<{ appId: string; map: Map<string, string> }>,
  /** The caller may be admitted as an AppMember of a user-owned App's team space (#1764): false under impersonation. */
  memberAdmitted = false,
): Promise<Map<string, Set<string>>> {
  const ids = [...new Set(folds.flatMap(({ map }) => [...map.keys()]))];
  const admitted = new Map<string, Set<string>>();
  if (ids.length === 0) return admitted;

  const rows = await db.memory.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, class: true, appId: true, ownerUserId: true, userMemoryOfAgentId: true,
      workerOf: { select: { id: true } },
    },
  });
  // The members' team-space rows: the one shared rule (appParticipation.ts), empty under impersonation.
  const memberTeamSpaceIds = memberAdmitted && callerUserId
    ? await userOwnedTeamSpaceIdsForMember(db, { userId: callerUserId }, rows)
    : new Set<string>();
  for (const row of rows) {
    if (row.userMemoryOfAgentId != null) continue;
    // An AgentMemoryItem is not a Worker-memory grant to the whole App.
    // Legacy/mistaken attachments must not bypass the holder/manager audience.
    if (row.class === 'app' && row.workerOf.length > 0) continue;
    // Rule 3 — a fold is never authority for a strict-owner class.
    if (row.class === 'personal' || row.class === 'private') continue;
    // Rule 2 — strict ownership admits the owner alone, nobody else, and no
    // credential-only principal. ONE exception (#1764, Holger "A"): the TEAM SPACE of a user-owned App, which
    // admits that App's members too. It is the owner's app-class row of the App the fold is for, with no Worker
    // or session shape; every other user-owned row (the owner's knowledge memory an agent carries, the agent's
    // system memory) stays the owner's alone.
    if (row.ownerUserId != null && row.ownerUserId !== callerUserId) {
      if (!(memberAdmitted && callerUserId && memberTeamSpaceIds.has(row.id))) continue;
    }
    // Rule 1 — an app-scoped row is contributed only by ITS App.
    admitted.set(
      row.id,
      new Set(
        row.appId == null
          ? folds.map((f) => f.appId)
          : folds.filter((f) => f.appId === row.appId).map((f) => f.appId),
      ),
    );
  }
  return admitted;
}
