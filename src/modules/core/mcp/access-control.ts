import { personalAppKeyReadIds } from '../../platform/lib/auth/personalAppKeyRead.js';
import { isPureAppKeyShape } from '../../platform/lib/appMemoryLinks.js';
import { mayBeOwnAppMemory, ownAppMemoryIds } from '../../platform/lib/appOwnMemory.js';
import { grantReadReachFor } from '../../platform/lib/grants/readGrant.js';
import { personalOrgAgentTextBatch } from '../../platform/lib/auth/personalOrgAgentInstall.js';
import { listAppInstallations, loadAppInstallationPage } from '../../platform/lib/appInstallations.js';
/**
 * MCP access-control: which memories can the caller read/write?
 *
 * Callers authenticate via an App Key and resolve to an `appId`; access is
 * gated by the App's installed Agents (via the `AppAgent` N:M join from
 * 023-app-shape; the pre-023 direct `App.agentId` FK was dropped in Phase 2b).
 * Per Constitution Principle V (Zero-Trust Apps), every read and write is
 * checked server-side here — Apps cannot self-attest.
 *
 * After 023-app-shape Phase 2b:
 *   - App ↔ Agent is N:M via `app_agents`. This module reads the "primary"
 *     (first installed) Agent for legacy single-Agent paths; multi-Agent
 *     dispatch ships with the US1 resolvers in their own PR.
 *   - The new authorization predicate (`src/lib/auth/resolveMemoryAuthorization`)
 *     is the long-term home for these decisions. The retrofit that delegates
 *     `canReadMemory` / `canWriteToMemory` to the predicate is a separate
 *     follow-up; this module keeps its own logic for now but uses the
 *     AppAgent helpers from `src/modules/platform/lib/appAgent.ts`.
 *
 * Carried forward from 008-agent-installation:
 *   - System memory is universally read-only from any App context
 *     (DEVELOP-from-App is gone). Per-attached-memory write caps remain
 *     governed by AgentMemoryItem.role.
 *   - Cross-org App↔Agent uses requires an active AgentOrgGrant; same-org
 *     installs auto-pass.
 */

import type { AgentSubscription, Memory, PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { isActiveAgentSubscription } from '../../platform/lib/agentSubscription.js';
import { isUserOwnedTeamSpaceMember, participantAppIds, userOwnedTeamSpaceIdsForMember } from '../../platform/lib/auth/appParticipation.js';
import { activeAgentInstallLicenseIds, activeAgentInstallLicenseIdsAcross, isAgentInstalled, isGrantedAgentMemoryRole } from '../../platform/lib/appAgent.js';
import { isAppSelectableBy, resolveUserApps } from '../../auth/auth/user-app-resolution.js';
import { getOrgReadableMemoryIds } from '../lib/auth/orgReadableMemory.js';
import { getOrgWritableMemoryIds } from '../lib/auth/orgWritableMemory.js';
import { independentUserItemAccess } from '../lib/auth/independentUserItemAccess.js';
import { sessionScopedMemoryIds } from '../../platform/lib/auth/sessionScopedMemoryIds.js';
import { cappedLinkLevel, type LinkCapMemory } from '../../platform/lib/auth/agentMemoryLinkCap.js';
import { LIVE_ORG_MEMBERSHIP } from '../../auth/lib/auth/liveOrgMembership.js';
import { isRunPrincipal } from '../../platform/lib/auth/runPrincipal.js';
import { isForeignUserHolding, isUserHolding } from '../../platform/lib/auth/userHolding.js';
import { mcpRequestSessionContext } from '../../platform/mcp/requestSession.js';
import { publicKnowledgeAmong, readsPublicKnowledgeWithoutUser } from '../lib/auth/publicKnowledgeRead.js';
import { userlessRunHoldsMemoryWriteGrant, type WriteDestination } from '../../platform/lib/grants/writeGrant.js';
import { installMemoryAudience, isInstallMemoryRow, readableInstallMemoryIds } from '../../platform/lib/auth/installMemory.js';
import { canManageAgentSystemMemory } from '../../platform/lib/auth/managedSystemMemory.js';
import { appTenantRowFilter, isAppScopedRowOf, isAppTenantRow } from '../../platform/lib/auth/teamSpace.js';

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
        const batch = independentUserItemAccess(db, principal.userId!, missing);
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
        includeSystemMemories: !isRunPrincipal(principal),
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

export async function getMemoryAccess(
  db: PrismaClient,
  auth: AuthContext,
): Promise<Map<string, string>> {
  // This map is only the session's verified reach. Point reads separately
  // admit named PUBLIC knowledge (0114 B), without putting it in discovery. The ordinary App
  // fold may include sibling AgentMemoryItems, so it cannot answer this shape.
  if (auth.appId && auth.sessionId && !auth.userId) {
    const ids = await sessionScopedMemoryIds(db, auth.appId, auth.sessionId, auth);
    const session = await db.session.findUnique({
      where: { id: auth.sessionId }, select: { appId: true, memoryId: true },
    });
    if (!session || session.appId !== auth.appId || ids.length === 0) return new Map();
    const rows = await db.memory.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { id: true, class: true, userMemoryOfAgentId: true, workerOf: { select: { id: true } } },
    });
    const scoped = new Map<string, string>();
    for (const row of rows) {
      // A session row misbound to the team's or a Worker's app-class memory
      // passes the read-scope provenance check; it is not session memory.
      if (row.class === 'app' &&
        (row.id !== session.memoryId || row.userMemoryOfAgentId === null || row.workerOf.length > 0)) continue;
      scoped.set(row.id, row.class === 'app' ? 'READ_WRITE' : 'READ_ONLY');
    }
    return scoped;
  }

  const access = new Map<string, string>();

  // ── Base: App-derived access ────────────────────────────────────────────
  // Delegated to the shared predicate above (#1092) — see its header for the
  // focus/union split and the session-isolation rule. Merged rather than
  // assigned so the max-merge below governs uniformly; `access` is empty here,
  // so this is the same result the two inlined arms produced.
  for (const [memoryId, level] of await getPrincipalAppMemoryAccess(db, auth)) {
    const existing = access.get(memoryId);
    if (!existing || (existing === 'READ_ONLY' && level === 'READ_WRITE')) {
      access.set(memoryId, level);
    }
  }

  // The team-space read fold remains READ_ONLY for a pure App key. A USER who
  // participates in an App may also write generic nodes into its team space
  // and free-standing app memories; the Worker and session shapes stay out.
  if (auth.userId) {
    const participantIds = await participantAppIds(db, auth, { includeMemberships: true });
    if (participantIds.length > 0) {
      const writableRows = await db.memory.findMany({
        where: {
          appId: { in: participantIds }, class: 'app', deletedAt: null,
          workerOf: { none: {} }, userMemoryOfAgentId: null,
          // Any owner here: the App owner's row is a user-owned App's team space, which a participant of that App (its
          // owner or, #1764, a member) writes; any other owner's row is not in this App's audience and is dropped below.
        },
        // hadron-internal#92: the App's organization rides on the same read (no extra query: the fold's cost is pinned).
        select: { id: true, appId: true, ownerUserId: true, organizationId: true, app: { select: { organizationId: true } } },
      });
      const writable = writableRows.filter((r) => r.app !== null && isAppTenantRow(r, r.app));
      // The App owner's row is a user-owned App's team space; a member reaches it by the one shared rule. Rows of an
      // org-owned App (ownerless) and the caller's own rows are as before; any other owner's row is dropped.
      const memberRows = await userOwnedTeamSpaceIdsForMember(db, auth, writable.map((r) => ({
        id: r.id, class: 'app', appId: r.appId, ownerUserId: r.ownerUserId, userMemoryOfAgentId: null,
      })));
      for (const row of writable) {
        if (row.ownerUserId !== null && row.ownerUserId !== auth.userId && !memberRows.has(row.id)) continue;
        access.set(row.id, 'READ_WRITE');
      }
    }
    for (const id of await getWorkerMemoryAccess(db, auth)) access.set(id, 'READ_WRITE');
  }

  // ── Direct org-read — parity with the portal getAccessibleMemoryIds ─────
  // A User principal can read org / public / subscription memories by virtue
  // of org membership, INDEPENDENT of App membership. This closes the
  // portal/MCP divergence that left a freshly-onboarded org member seeing
  // memories in the portal but none over MCP until they installed an Agent
  // (the 2026-06-13 Micromentor onboarding incident). The shared
  // getOrgReadableMemoryIds helper guarantees the two surfaces compute the
  // same set.
  //
  // Granted READ_ONLY: org membership confers read; writes on ordinary org
  // memories stay gated by the App/agent path above. The separate participant
  // upgrade above handles app-class team rows. Gated
  // on auth.userId, so App Key callers (no userId) are unaffected — their
  // App/session isolation is unchanged. personal/private memories are never
  // in this set; their strict-owner path in canReadMemory / canWriteToMemory
  // is the sole gate and runs before this map is consulted.
  if (auth.userId) {
    for (const memoryId of await getOrgReadableMemoryIds(db, auth.userId)) {
      // Don't downgrade a READ_WRITE already granted via the App path.
      if (!access.has(memoryId)) access.set(memoryId, 'READ_ONLY');
    }
    // #1640 (DR = A): the org-member write arm GraphQL already honors. An App
    // selection never removes it. Not for an AppRun or an impersonation, which
    // act for their own App / are a read-only support view.
    if (!isRunPrincipal(auth) && !auth.impersonation) {
      for (const memoryId of await getOrgWritableMemoryIds(db, auth.userId)) {
        access.set(memoryId, 'READ_WRITE');
      }
    }
  }

  // ── spec 047: user-owned (non-personal) memories ────────────────────────
  // A user-owned memory (ownerUserId === caller) grants READ_WRITE to its owner.
  // The narrow Worker-holder exception was folded above. Only NON-personal
  // classes go in this map
  // — the map is personal-free by design; listing and #6055's personal-key
  // read reach are folded separately. App-key callers never match this write
  // arm. canReadMemory / canWriteToMemory
  // remain the canonical per-memory gates (no role-only admin bypass).
  if (auth.userId) {
    const owned = await db.memory.findMany({
      where: {
        ownerUserId: auth.userId,
        class: { notIn: ['personal', 'private'] },
        // #2044: an install memory is decided by its own arm below, so a
        // user-owned App's owner is no blanket READ_WRITE on one (it must not
        // survive the App's soft deletion, R45: no content reads).
        isInstallMemory: false,
        deletedAt: null,
      },
      select: { id: true },
    });
    for (const { id } of owned) access.set(id, 'READ_WRITE');

    // ── #2044: install memories — read for participants, write for managers ──
    for (const id of await readableInstallMemoryIds(db, auth)) access.set(id, 'READ_ONLY');
  }

  return access;
}

/**
 * Worker working-memory access for its current holder and App managers
 * (cor:acl:010:01), including a user-owned App's distinct holder. The memory
 * must belong to the same App and tenant owner as the live casting.
 */
export async function getWorkerMemoryAccess(
  db: PrismaClient,
  auth: Pick<AuthContext, 'userId' | 'impersonation'>,
): Promise<string[]> {
  if (!auth.userId) return [];
  const managerMemberships = await db.orgMember.findMany({
    where: {
      userId: auth.userId, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] },
      ...(auth.impersonation ? { organizationId: auth.impersonation.orgId } : {}),
    },
    select: { organizationId: true },
  });
  const orgIds = managerMemberships.map((m) => m.organizationId);
  const workers = await db.worker.findMany({
    where: {
      memoryId: { not: null },
      app: { deletedAt: null, uninstalledAt: null },
      OR: [
        ...(!auth.impersonation ? [
          { heldByUserId: auth.userId, retiredAt: null },
          { app: { ownerUserId: auth.userId } },
        ] : []),
        { app: { organizationId: { in: orgIds } } },
      ],
    },
    select: { memoryId: true, appId: true, app: { select: { ownerUserId: true, organizationId: true } } },
  });
  if (workers.length === 0) return [];
  const memories = await db.memory.findMany({
    where: {
      id: { in: workers.map((w) => w.memoryId!).filter(Boolean) },
      class: 'app', deletedAt: null, userMemoryOfAgentId: null,
    },
    select: { id: true, appId: true, ownerUserId: true, organizationId: true },
  });
  const valid = new Map(memories.map((m) => [m.id, m]));
  return workers.filter((w) => {
    const memory = valid.get(w.memoryId!);
    return !!memory && memory.appId === w.appId && memory.ownerUserId === w.app.ownerUserId
      && isAppTenantRow(memory, w.app);
  }).map((w) => w.memoryId!);
}

/**
 * Options of the single-memory gates ({@link canReadMemory},
 * {@link canWriteToMemory}).
 */
export interface MemoryGateOptions {
  /**
   * The caller named this memory, or one of its nodes, explicitly in the
   * request (#1503), including a named parentRel for a subtree query. Only then may a strict owner's memory in another App be
   * evaluated as that App. Opt-in: traversals (stored edges, linked task
   * refs), listings and discovery leave it unset and stay with the selected
   * App, so a forgotten option fails closed.
   */
  explicitRef?: boolean;
  /**
   * #2484: the node the caller is about to create or update, and where. Named ONLY by the node write door and the run
   * write pre-check; every other verb (delete, move, edges, settings, stored files) leaves it unset. It is what lets
   * an App's `memory.write` grant ({@link userlessRunHoldsMemoryWriteGrant}) answer at all, so a forgotten option
   * fails closed.
   */
  destination?: WriteDestination;
}

/** {@link MemoryGateOptions} for a gate on a caller-supplied memory or node reference. */
export const EXPLICIT_REF: MemoryGateOptions = Object.freeze({ explicitRef: true });

/**
 * The App a strict owner's personal/private memory is evaluated against
 * (#1503, Holger's ruling (c) of 2026-10-01).
 *
 * Normally this is the selected App (`auth.appId`). When a DIRECT user
 * credential (a user id, no bound session, no impersonation) explicitly names
 * its own memory that belongs to a different App, the memory's own App is the
 * call's App: an explicit reference outranks the selection
 * (`cor:acl:020:01`). The substitution is admitted only when the user could
 * have selected that App themselves ({@link isAppSelectableBy}). Other
 * principals retain their App and subscription checks; #5669 admits a direct
 * owner explicitly before this substitution is needed.
 *
 * Not substituted:
 * - unless the gate was called for an explicit reference
 *   (`opts.explicitRef`): traversals, listings and discovery stay with the
 *   selected App;
 * - for a bound session or an impersonation, which must not leave their App
 *   scope;
 * - for an AppRun ({@link isRunPrincipal}), which carries the on-behalf-of
 *   user's id but acts for its own App;
 * - for a pure App key, which has no user id and never owns a personal memory.
 */
async function strictOwnerCallAppId(
  db: PrismaClient,
  auth: AuthContext,
  memory: { appId: string | null },
  opts: MemoryGateOptions,
): Promise<string | undefined> {
  if (
    opts.explicitRef && auth.appId && auth.userId && !auth.sessionId &&
    !auth.impersonation && !isRunPrincipal(auth) &&
    memory.appId !== null && memory.appId !== auth.appId &&
    (await isAppSelectableBy(auth.userId, memory.appId, db))
  ) {
    return memory.appId;
  }
  return auth.appId;
}

/** #5669: only a recognized unbound user credential acts as the owner themselves.
 * Auth middleware sets signInCredential for user JWTs and apiKeyId for user keys; the GraphQL context adds
 * portalHumanUserId for a sign-in. These markers are server-owned, never supplied by caller input.
 *
 * A recognized unbound owner credential includes a scoped `hdr_user` key held by an agent client: the key
 * resolves to the owner, and its holder is not a separate authorization input (Victor's R1 reading,
 * https://github.com/hadron-memory/hadron-server/pull/5773#issuecomment-7314169394). App keys, bound or
 * refused sessions, impersonations and run principals never become direct owners.
 */
function directMemoryOwner(auth: AuthContext, userId: string | null): boolean {
  const binding = mcpRequestSessionContext(auth);
  return !!userId && auth.userId === userId && (auth.signInCredential === true || !!auth.apiKeyId || auth.portalHumanUserId === userId) &&
    !auth.appKeyId && !auth.impersonation && !isRunPrincipal(auth) &&
    !binding.sessionId && binding.sessionBindingRefused !== true;
}

/**
 * Check if a caller has write access to a specific memory.
 *
 * Personal-class memories (FR-016 + 008 FR-011): strict ownership — only
 * Memory.userId can write, no ADMIN/OWNER bypass, and no platform-admin bypass. A direct owner
 * (see directMemoryOwner) needs no subscription for an explicit reference; discovery remains scoped to
 * the selected App. Delegated paths keep their App and subscription gates.
 *
 * Private-class memories (added 2026-05-24): same gates as personal in
 * this legacy access-control layer — strict ownership; the recognized direct owner bypasses
 * App isolation and AgentSubscription for explicit references (#5669). The "not shareable" semantic
 * is enforced one layer up (the MemoryShare create path rejects non-personal classes), so the
 * gates here are identical to personal's.
 *
 * Other memory classes: ADMIN/OWNER bypass + App.agent_id-derived membership +
 * AgentMemoryItem.role caps.
 */
export async function canWriteToMemory(
  db: PrismaClient,
  auth: AuthContext,
  memoryId: string,
  opts: MemoryGateOptions = {},
): Promise<boolean> {
  const memory = await db.memory.findUnique({
    where: { id: memoryId },
    select: {
      class: true, userId: true, userMemoryOfAgentId: true, appId: true,
      ownerUserId: true, organizationId: true, installOfAgentId: true, isInstallMemory: true,
      createdBy: true,
      workerOf: { select: { id: true } },
      // hadron-internal#94: the App's organization rides on the same read, for the tenant bound on the app-class arms.
      app: { select: { organizationId: true } },
    },
  });

  if (!memory) return false;
  // #2044: an install memory has its own audience (installMemory.ts) and no
  // role shortcut below reaches it: not a platform role, not the owner arm.
  // Writes to it go through the GraphQL door (`install: { app, agent }`), which holds the
  // authority fence (Diego P2 on #2064); an inline MCP writer cannot, so it gets no write.
  if (isInstallMemoryRow(memory)) return false;

  // #5404 (cor:acl:140:02, cor:agt:010:01): the one way a USERLESS run principal writes outside what it already could, a signed
  // `memory.write` grant held by its App that covers THIS destination, judged live (it replaces ruling 0083's unsigned write grant,
  // #2484, whose rows are deleted at deploy). Additive and fail-closed: a miss falls through to every rule below unchanged. It sits
  // before the personal/private branch because that branch answers a run principal with no user false, and a private memory is
  // otherwise "categorically unavailable to every AppRun" (#1719 R5a): the memory's OWNER lifts that by signing the grant, never for
  // an encrypted one.
  if (opts.destination && await userlessRunHoldsMemoryWriteGrant(db, auth, memoryId, opts.destination)) return true;

  if (memory.class === 'personal' || memory.class === 'private') {
    if (auth.userId !== memory.userId || auth.impersonation) return false;
    // #1719 R5a: private is categorically unavailable to every AppRun,
    // including detached/free-standing holdings. No input or grant overrides it.
    if (memory.class === 'private' && isRunPrincipal(auth)) return false;

    // Explicit references reach the owner's own row even after the App is uninstalled (#5669).
    if (opts.explicitRef && directMemoryOwner(auth, memory.userId)) return true;

    // 034-memory-class-access: a FREE-STANDING personal/private memory
    // (app_id AND agent both NULL — user-owned, created outside any App) is
    // owner-only with no App/agent scope, so the strict-owner check above is
    // the whole gate. Mirror of canReadMemory — see the rationale there.
    if (memory.appId === null && memory.userMemoryOfAgentId === null) {
      return true;
    }

    // #1503: an explicit reference to the owner's own memory in another App
    // is evaluated as that App (see strictOwnerCallAppId).
    const callAppId = await strictOwnerCallAppId(db, auth, memory, opts);
    if (callAppId) {
      // Per-App isolation: a session through App A cannot write the personal
      // memory at (B.id, user.id) for some other App B of the same Agent.
      // Existing rows that pre-date the migration may have appId = NULL —
      // accept them ONLY when the calling App has the memory's Agent
      // installed via AppAgent. Without that guard, an App for Agent Y could
      // satisfy the AgentSubscription check (using one of its installed
      // Agents) and then touch a legacy memory that was actually created
      // for Agent X.
      if (memory.appId !== null) {
        if (memory.appId !== callAppId) return false;
      } else {
        // Legacy row: require the calling App to have the memory's Agent
        // installed. If userMemoryOfAgentId is null (pre-005 ghost row) we
        // can't prove the match, so deny — backfilling app_id is the path
        // forward.
        //
        // Perf note: this branch performs an extra PK lookup per check
        // (N+1 for bulk operations). The cost is bounded — it only fires
        // for legacy rows with `memory.appId IS NULL`, a strictly
        // shrinking set as new writes always populate app_id. Adding a
        // request-scoped (appId, agentId) cache on AuthContext is the
        // long-term answer; deferred until the predicate retrofit
        // (Phase 2c) lands its own cache.
        if (
          !memory.userMemoryOfAgentId ||
          !(await isAgentInstalled(db, callAppId, memory.userMemoryOfAgentId))
        ) {
          return false;
        }
      }

      // AgentSubscription check uses the memory's own Agent (chk_memory_personal_agent_id
      // guarantees `userMemoryOfAgentId` is non-null for personal-class rows
      // created post-023; legacy null rows already denied above).
      if (directMemoryOwner(auth, memory.userId)) return true;
      if (!memory.userMemoryOfAgentId || !memory.userId) return false;
      const sub = await db.agentSubscription.findUnique({
        where: {
          userId_agentId: {
            userId: memory.userId,
            agentId: memory.userMemoryOfAgentId,
          },
        },
      });
      if (!sub || !isActiveAgentSubscription(sub)) return false;
    }
    return true;
  }

  // spec 047: user-owned non-personal memories are owner-only, except a
  // Worker's working memory also admits its current holder. The shared Worker
  // gate checks the live casting, row shape, and matching App tenant owner.
  if (memory.ownerUserId !== null) {
    if (auth.userId === memory.ownerUserId) return true;
    // #1764: and the team space of a user-owned App admits that App's members.
    if (await isUserOwnedTeamSpaceMember(db, auth, { id: memoryId, ...memory }, { hold: true })) return true;
    // #2206 case 2 (cor:dmo:050:13): a user-owned Agent's system memory is also written by whoever manages the Agent,
    // which includes platform admins. Only that row; every other user-owned memory stays the owner's.
    if (memory.class === 'system' && await canManageAgentSystemMemory(db, auth, memoryId)) return true;
    return memory.class === 'app' &&
      (await getWorkerMemoryAccess(db, auth)).includes(memoryId);
  }

  if (memory.class === 'app') {
    // hadron-internal#94: a row carrying an organization App's id under another organization is not that App's row (the
    // read fold's comparison, #92), so no arm below admits a write into it: not the session key, the Worker or per-user
    // shapes, the platform ADMIN/OWNER role, nor App participation. The write gate is never wider than the read gate.
    if (memory.app && !isAppTenantRow(memory, memory.app)) return false;
    // A session-bound App key may write only its own bound memory. The scope
    // helper rechecks the live App, install and memory provenance; its other
    // admissible row (the agent's system memory) is deliberately not writable.
    if (auth.appId && auth.sessionId && !auth.userId) {
      if (memory.workerOf.length > 0 || memory.userMemoryOfAgentId === null) return false;
      const session = await db.session.findUnique({
        where: { id: auth.sessionId },
        select: { appId: true, memoryId: true },
      });
      return session?.appId === auth.appId && session.memoryId === memoryId &&
        (await sessionScopedMemoryIds(db, auth.appId, auth.sessionId, auth)).includes(memoryId);
    }
    // Worker and session rows are not App-wide generic-write targets. In
    // particular, an org CONTRIBUTOR or AppMember may not turn participation
    // into a write on another principal's working/scratch memory.
    if (memory.workerOf.length > 0) {
      if (auth.roles?.includes('ADMIN') || auth.roles?.includes('OWNER')) return true;
      return (await getWorkerMemoryAccess(db, auth)).includes(memoryId);
    }
    if (memory.userMemoryOfAgentId !== null) {
      return auth.roles?.includes('ADMIN') === true || auth.roles?.includes('OWNER') === true;
    }
    if (auth.roles?.includes('ADMIN') || auth.roles?.includes('OWNER')) return true;
    if (!auth.userId || !memory.appId) return false;
    return (await participantAppIds(db, auth, { includeMemberships: true })).includes(memory.appId);
  }

  // A bound pure App key cannot use a role shortcut to leave its session.
  // The scoped map gives non-app memories read reach at most.
  if (auth.appId && auth.sessionId && !auth.userId) return false;

  // #2206 case 1 (cor:dmo:050:13): an org-owned Agent's system memory is written by whoever manages the Agent, the
  // org's ADMINs and OWNERs, on every transport and with or without a selected App. App participation is not
  // management, and the access map below never grants this write.
  if (memory.class === 'system' && await canManageAgentSystemMemory(db, auth, memoryId)) return true;

  // Non-personal memory: standard checks. Per D-2026-05-21-003, when
  // auth.appId is unset (multi-App OAuth caller without selection),
  // getMemoryAccess unions across all the user's accessible Apps —
  // the access map answers the question "does the caller have RW on
  // this memory via *any* of their App memberships?"
  // hadron-internal#88: no role shortcut reaches another user's chat holding; it falls to the access map, which never holds it.
  if (!isForeignUserHolding(memory, auth.userId) && (auth.roles?.includes('ADMIN') || auth.roles?.includes('OWNER'))) return true;

  const access = await getMemoryAccess(db, auth);
  return access.get(memoryId) === 'READ_WRITE';
}

/**
 * #2206: a memory this caller may write but may not read the content of, so a write's response is concealed
 * (`concealWriteBeyondRead`) and every operation that would move or reveal existing content (move, merge,
 * search-replace, dry run included) answers as for a memory the caller cannot see. Today that is a user-owned Agent's
 * system memory written by a platform admin, who manages the Agent (cor:dmo:050:13) but reads its content only once
 * #1734 builds that read; judged by the canonical content gate, so it lifts by itself when #1734 widens it. An App's
 * install memory keeps its own audience rules (installMemory.ts) and is not answered here.
 */
export async function isWriteBeyondRead(
  db: PrismaClient,
  auth: AuthContext,
  memoryId: string,
): Promise<boolean> {
  const memory = await db.memory.findUnique({ where: { id: memoryId }, select: { class: true, ownerUserId: true, isInstallMemory: true } });
  if (!memory || memory.class !== 'system' || memory.isInstallMemory || memory.ownerUserId === null) return false;
  if (auth.userId === memory.ownerUserId) return false;
  return !(await canReadMemory(db, auth, memoryId));
}

type MemoryReadRow = Pick<
  Memory,
  'id' | 'class' | 'userId' | 'userMemoryOfAgentId' | 'appId' | 'ownerUserId' | 'organizationId' | 'installOfAgentId' | 'isInstallMemory' | 'createdBy'
>;
type SubscriptionReadRow = Pick<AgentSubscription, 'activatedAt' | 'expiresAt' | 'revokedAt'>;

interface MemoryReadRowOptions extends MemoryGateOptions {
  access?: Map<string, string>;
  workerMemoryIds?: ReadonlySet<string>;
  installedAgentIds?: ReadonlySet<string>;
  subscriptionsByAgentId?: ReadonlyMap<string, SubscriptionReadRow>;
  /** #3306: the PUBLIC knowledge among a batch's candidates, looked up once for a principal with no user. */
  publicKnowledgeIds?: ReadonlySet<string>;
  /**
   * #5423: the ids among a batch's candidates that `grantReadReachFor` returns for this auth, read once for the batch. When set,
   * the row gate looks the row up here instead of calling `grantReadReachFor(…, [id])` per row; the same function judged the
   * same ids, so the admitted rows are the same. Unset (a point read), the row gate asks for itself.
   */
  grantReachIds?: ReadonlySet<string>;
  /** #5423: as `grantReachIds`, for `ownAppMemoryIds` over the batch's own-shaped candidates. */
  ownAppMemoryIds?: ReadonlySet<string>;
  /** #6055: the same personal-key judge, loaded once for a batch. */
  personalAppKeyIds?: ReadonlySet<string>;
}

/**
 * #3519 (rulings 0226 + 0232, cor:cht:010:02, cor:api:000): the no-App knowledge holding `startChat` creates is read by
 * the user it serves, on MCP as on GraphQL. A pure function of the request's auth and the loaded row: never an access-map
 * entry, so enumeration, writes and `getMemoryAccess` are untouched. `createdBy` is compared with the user id only, never
 * with an App or client id (an anonymous session's memory stores an App id there). An AppRun, an App key, an
 * impersonation, and any worker session bound to the request (at init or per request) get no arm; a named binding that
 * was refused fails closed, so a worker never silently becomes its human creator (cor:agt:050:08).
 */
function readsOwnNoAppHolding(auth: AuthContext, memory: MemoryReadRow): boolean {
  if (memory.class !== 'knowledge' || memory.appId !== null || memory.userMemoryOfAgentId === null) return false;
  if (!auth.userId || memory.createdBy === null || memory.createdBy !== auth.userId) return false;
  if (auth.impersonation || isRunPrincipal(auth) || auth.appKeyId) return false;
  const binding = mcpRequestSessionContext(auth);
  return !binding.sessionId && binding.sessionBindingRefused !== true;
}

/** Apply the canonical MCP memory-read gate to a row that is already loaded. */
async function canReadMemoryRow(
  db: PrismaClient,
  auth: AuthContext,
  memory: MemoryReadRow,
  opts: MemoryReadRowOptions = {},
): Promise<boolean> {
  // #2044: an install memory's content is its live App's participants alone.
  if (isInstallMemoryRow(memory)) return (await installMemoryAudience(db, auth, memory)).read;
  // #5398: a pure App key reads its own App's shared app-class memory (the one predicate, READ only). Also above the
  // user-owned branch below, which would refuse a user-owned App's own memory first.
  if (mayBeOwnAppMemory(auth, memory) && (opts.ownAppMemoryIds ?? await ownAppMemoryIds(db, auth, [memory.id])).has(memory.id)) return true;
  if (memory.class === 'personal' || memory.class === 'private') {
    // #1719 R5a: private is categorically unavailable to every AppRun,
    // including detached/free-standing holdings. No input or grant overrides it.
    // #3401 D3: it runs first, before the session arm below, because a run
    // principal can carry an App and a session with no user.
    if (memory.class === 'private' && isRunPrincipal(auth)) return false;
    // #3401 (ruling 0203, cor:acl:010:02 "acting on the owner's behalf"): a
    // pure App key bound to a session reads that session's personal or private
    // memory exactly when the forced session map holds it. The map is the one
    // shared predicate (`sessionScopedMemoryIds`), which re-validates the
    // binding and checks the owner, the subscription and the App + Agent
    // match; nothing here re-derives it. Impersonation never takes this arm.
    if (auth.appId && auth.sessionId && !auth.userId && !auth.impersonation) {
      return (opts.access ?? await getMemoryAccess(db, auth)).has(memory.id);
    }
    if (memory.class === 'personal' && (opts.personalAppKeyIds ?? new Set(await personalAppKeyReadIds(db, auth, memory.id))).has(memory.id)) return true;
    if (auth.userId !== memory.userId || auth.impersonation) return false;

    if (opts.explicitRef && directMemoryOwner(auth, memory.userId)) return true;

    // 034-memory-class-access: a FREE-STANDING personal/private memory
    // (app_id AND agent both NULL — user-owned, created outside any App) is
    // owner-only with no App/agent scope, so the strict-owner check above is
    // the whole gate. Without this short-circuit an owner operating through an
    // active App (auth.appId set) is wrongly denied their OWN memory: the
    // app_id-NULL branch below assumes a *legacy* agent-scoped row and demands
    // an installed agent, which a free-standing row (agent NULL) can't satisfy.
    if (memory.appId === null && memory.userMemoryOfAgentId === null) {
      return true;
    }

    // #1503: the same call-App rule as canWriteToMemory, so read and write agree.
    const callAppId = await strictOwnerCallAppId(db, auth, memory, opts);
    if (callAppId) {
      // Same legacy guard as canWriteToMemory: when memory.appId is NULL,
      // require the calling App to have the memory's Agent installed via
      // AppAgent.
      if (memory.appId !== null) {
        if (memory.appId !== callAppId) return false;
      } else {
        if (!memory.userMemoryOfAgentId) return false;
        const installed = opts.installedAgentIds
          ? opts.installedAgentIds.has(memory.userMemoryOfAgentId)
          : await isAgentInstalled(db, callAppId, memory.userMemoryOfAgentId);
        if (!installed) return false;
      }

      if (directMemoryOwner(auth, memory.userId)) return true;
      if (!memory.userMemoryOfAgentId || !memory.userId) return false;
      const sub = opts.subscriptionsByAgentId
        ? opts.subscriptionsByAgentId.get(memory.userMemoryOfAgentId)
        : await db.agentSubscription.findUnique({
            where: {
              userId_agentId: {
                userId: memory.userId,
                agentId: memory.userMemoryOfAgentId,
              },
            },
          });
      if (!sub || !isActiveAgentSubscription(sub)) return false;
    }
    return true;
  }

  // #5321: a pure App key holding grant:read, or a userless run, reads a memory its App holds a live read grant for (judged at
  // use, READ only, the one judge). #5418 (Bridget's carry from #5411, option 3): BELOW the personal/private branch above, so
  // #1719 R5a and the strict-owner rules answer first whatever a grant names, and ABOVE the user-owned branch below, which
  // would refuse a user-owned knowledge or group memory such a grant names (cor:acl:140:02 form (b)). Here it is load-bearing:
  // the access map does not reach a point read of a user-owned memory, because that branch answers first. A miss falls through.
  if (isPureAppKeyShape(auth) && (opts.grantReachIds ?? await grantReadReachFor(db, auth, [memory.id])).has(memory.id)) return true;

  // The only non-owner reach into a user-owned non-strict memory is the
  // current holder of a live Worker's working memory, and the grant arm above.
  if (memory.ownerUserId !== null) {
    if (auth.userId === memory.ownerUserId) return true;
    // #1764: and the team space of a user-owned App admits that App's members.
    if (await isUserOwnedTeamSpaceMember(db, auth, memory)) return true;
    return memory.class === 'app' &&
      (opts.workerMemoryIds ?? new Set(await getWorkerMemoryAccess(db, auth))).has(memory.id);
  }

  if (auth.appId && auth.sessionId && !auth.userId) {
    const access = opts.access ?? await getMemoryAccess(db, auth);
    if (access.has(memory.id)) return true;
    // 0114 B: the sole outside-session exception is named PUBLIC knowledge, read-only.
    return readsPublicKnowledgeWithoutUser(auth) &&
      (opts.publicKnowledgeIds ?? await publicKnowledgeAmong(db, [memory.id])).has(memory.id);
  }

  if (readsOwnNoAppHolding(auth, memory)) return true;
  // hadron-internal#88 (cor:cht:010:02): a per-user chat holding is its creator's alone, so no role bypass, App fold or
  // organisation access map below admits anybody else. Judged by the same predicate as the record gate.
  if (isUserHolding(memory)) return false;

  // Non-personal memory: ADMIN/OWNER bypass + access map check.
  // Per D-2026-05-21-003, when auth.appId is unset (multi-App OAuth caller
  // without selection), getMemoryAccess unions across all the user's
  // accessible Apps — the access map answers "does the caller have read
  // on this memory via *any* of their App memberships?"
  if (auth.roles?.includes('ADMIN') || auth.roles?.includes('OWNER')) return true;
  // `opts.access` is a REQUEST-SCOPED memo of this same call for this same
  // auth, nothing more — a caller checking many memories at once would
  // otherwise rebuild the whole App fold per memory.
  const access = opts.access ?? (await getMemoryAccess(db, auth));
  if (access.has(memory.id)) return true;
  // #3306 / ruling 0104: PUBLIC knowledge is read-only for a principal with no user, whatever its items. A point
  // answer only: the access map above never carries it, so no listing enumerates it.
  if (!readsPublicKnowledgeWithoutUser(auth)) return false;
  return (opts.publicKnowledgeIds ?? await publicKnowledgeAmong(db, [memory.id])).has(memory.id);
}

/**
 * Check if a caller has read access to a specific memory.
 *
 * Personal-class memories enforce strict ownership (FR-016) — even ADMIN/OWNER
 * cannot read another user's personal memory. The 008 per-App isolation
 * (Memory.app_id === auth.appId) also applies. Private-class memories
 * (added 2026-05-24) follow the same rules in this layer.
 */
export async function canReadMemory(
  db: PrismaClient,
  auth: AuthContext,
  memoryId: string,
  opts: { access?: Map<string, string> } & MemoryGateOptions = {},
): Promise<boolean> {
  const memory = await db.memory.findUnique({
    where: { id: memoryId },
    select: {
      id: true,
      class: true,
      userId: true,
      userMemoryOfAgentId: true,
      appId: true,
      ownerUserId: true,
      organizationId: true,
      installOfAgentId: true,
      isInstallMemory: true,
      createdBy: true,
    },
  });
  if (!memory) return false;
  // A caller-supplied App fold cannot override a bound session's hard scope.
  const sessionBoundKey = Boolean(auth.appId && auth.sessionId && !auth.userId);
  return canReadMemoryRow(db, auth, memory,
    sessionBoundKey ? { ...opts, access: await getMemoryAccess(db, auth) } : opts);
}

/**
 * Batch the canonical MCP memory-read gate across a candidate set.
 *
 * This is the bulk companion to {@link canReadMemory}: it loads Memory rows
 * once, builds the non-admin access map once, and batches the two
 * personal/private side lookups (legacy AppAgent installs and subscriptions).
 * The final decision stays in `canReadMemoryRow`, so discovery surfaces cannot
 * replace the real gate with an ownership-only predicate.
 * Callers with a narrower or multi-Agent App fold may pass it as `opts.access`.
 */
export async function filterReadableMemoryIds(
  db: PrismaClient,
  auth: AuthContext,
  memoryIds: Iterable<string>,
  opts: { access?: Map<string, string> } = {},
): Promise<Set<string>> {
  const ids = [...new Set(memoryIds)];
  if (ids.length === 0) return new Set();

  const memories = await db.memory.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      class: true,
      userId: true,
      userMemoryOfAgentId: true,
      appId: true,
      ownerUserId: true,
      organizationId: true,
      installOfAgentId: true,
      isInstallMemory: true,
      createdBy: true,
    },
  });

  const isPlatformAdmin = auth.roles?.includes('ADMIN') || auth.roles?.includes('OWNER');
  const sessionBoundKey = Boolean(auth.appId && auth.sessionId && !auth.userId);
  const access = sessionBoundKey
    ? await getMemoryAccess(db, auth)
    : opts.access ?? (isPlatformAdmin ? undefined : await getMemoryAccess(db, auth));
  const publicKnowledgeIds = readsPublicKnowledgeWithoutUser(auth)
    ? await publicKnowledgeAmong(db, memories.map((memory) => memory.id)) : undefined;
  const workerMemoryIds = memories.some((memory) =>
    memory.class === 'app' && memory.ownerUserId !== null && memory.ownerUserId !== auth.userId)
    ? new Set(await getWorkerMemoryAccess(db, auth)) : undefined;
  // #5423: the two pure-key arms of the row gate, judged once for the whole batch instead of once per row. Each is the same
  // function over the same candidate ids, so a row is admitted exactly when the per-row call would have admitted it.
  const grantReachIds = memories.length > 0 && isPureAppKeyShape(auth)
    ? await grantReadReachFor(db, auth, memories.map((memory) => memory.id)) : undefined;
  const personalAppKeyIds = memories.some(memory => memory.class === 'personal')
    ? new Set(await personalAppKeyReadIds(db, auth)) : undefined;
  const ownCandidates = memories.filter((memory) => mayBeOwnAppMemory(auth, memory));
  const ownAppIds = ownCandidates.length
    ? await ownAppMemoryIds(db, auth, ownCandidates.map((memory) => memory.id)) : undefined;
  let installedAgentIds: Set<string> | undefined;
  let subscriptionsByAgentId: Map<string, SubscriptionReadRow> | undefined;

  if (auth.appId && auth.userId) {
    const ownedPersonal = memories.filter(
      (memory) =>
        (memory.class === 'personal' || memory.class === 'private') &&
        memory.userId === auth.userId &&
        memory.userMemoryOfAgentId !== null,
    );
    const legacyAgentIds = [
      ...new Set(
        ownedPersonal
          .filter((memory) => memory.appId === null)
          .map((memory) => memory.userMemoryOfAgentId!),
      ),
    ];
    const installed = legacyAgentIds.length
      ? (await listAppInstallations(db,auth.appId)).filter(row=>legacyAgentIds.includes(row.agentId))
      : [];
    installedAgentIds = new Set(installed.map((row) => row.agentId));

    const subscriptionAgentIds = [
      ...new Set(
        ownedPersonal
          .filter(
            (memory) =>
              memory.appId === auth.appId ||
              (memory.appId === null && installedAgentIds!.has(memory.userMemoryOfAgentId!)),
          )
          .map((memory) => memory.userMemoryOfAgentId!),
      ),
    ];
    const subscriptions = subscriptionAgentIds.length
      ? await db.agentSubscription.findMany({
          where: { userId: auth.userId, agentId: { in: subscriptionAgentIds } },
          select: { agentId: true, activatedAt: true, expiresAt: true, revokedAt: true },
        })
      : [];
    subscriptionsByAgentId = new Map(
      subscriptions.map(({ agentId, ...subscription }) => [agentId, subscription]),
    );
  }

  const readable = new Set<string>();
  for (const memory of memories) {
    if (
      await canReadMemoryRow(db, auth, memory, {
        access,
        workerMemoryIds,
        installedAgentIds,
        subscriptionsByAgentId,
        publicKnowledgeIds,
        grantReachIds,
        ownAppMemoryIds: ownAppIds,
        personalAppKeyIds,
      })
    ) {
      readable.add(memory.id);
    }
  }
  return readable;
}

/**
 * Get the set of memory IDs the caller can see.
 * Returns null to mean "all" (for ADMIN/OWNER) — but personal-class
 * memories never appear in an ADMIN/OWNER's "see all" list (FR-016
 * strict ownership applies), so callers MUST additionally apply the
 * personal-class filter when iterating memories.
 */
export async function getAccessibleMemoryIds(
  db: PrismaClient,
  auth: AuthContext,
): Promise<string[] | null> {
  if (auth.roles?.includes('ADMIN') || auth.roles?.includes('OWNER')) return null;

  // Per D-2026-05-21-003 advisory branch: when no active App is selected
  // but the caller is an authenticated user, getMemoryAccess unions across
  // all the user's accessible Apps. Returns [] for unauthenticated callers
  // and for users with no App memberships.
  const access = await getMemoryAccess(db, auth);
  return [...new Set([...access.keys(), ...await personalAppKeyReadIds(db, auth)])];
}

/**
 * Why a write the caller may not make was refused (#1774, #1640 DR = A item 2).
 *
 * Returns a sentence to append to the established "Write access denied"
 * message, or '' when there is nothing safe to add. A cause is named ONLY for a
 * caller who can read the memory: for anyone else the refusal stays the bare
 * text, so it never says anything about a memory the caller cannot see. The
 * text names the missing grant, never another principal or another tenant's App.
 */
const ROLE_ORDER_FOR_WRITE: Record<string, number> = { READER: 0, CONTRIBUTOR: 1, ADMIN: 2, OWNER: 3 };

export async function explainWriteRefusal(
  db: PrismaClient,
  auth: AuthContext,
  memoryId: string,
): Promise<string> {
  if (!(await canReadMemory(db, auth, memoryId, EXPLICIT_REF))) return '';
  const memory = await db.memory.findUnique({
    where: { id: memoryId },
    select: { class: true, appId: true, organizationId: true, ownerUserId: true, app: { select: { organizationId: true } } },
  });
  if (!memory) return '';
  // The refusal that brought us here may have been STATE, not capability (a
  // lock or a transfer in flight). A caller who can write now is owed no cause.
  if (await canWriteToMemory(db, auth, memoryId, EXPLICIT_REF)) return '';

  if (auth.impersonation) return ' An impersonation session is a read-only support view.';
  if (isRunPrincipal(auth)) return ' An App run writes only within its own App\'s scope.';
  if (auth.appId && auth.sessionId && !auth.userId) {
    // #3401: the key now reads its session's personal/private memory, but the write question stays open
    // (cor:acl:010:04), so that refusal keeps its bare text, byte-identical to before the read arm.
    if (memory.class === 'personal' || memory.class === 'private') return '';
    return ' A session-bound App key writes only its own session memory.';
  }
  // Strict-owner and user-owned memories name no cause: their audience is the
  // owner alone, and the owner's own gates (App isolation, subscription) are not
  // something to describe to a reader.
  if (memory.class === 'personal' || memory.class === 'private' || memory.ownerUserId !== null) return '';
  if (memory.appId !== null) {
    // hadron-internal#94: an app-class row outside its App's tenant is no App's row to write (the write gate's comparison), so
    // neither participation nor joining the App would help: no hint.
    if (memory.class === 'app' && memory.app && !isAppTenantRow(memory, memory.app)) return '';
    // A participant who is refused holds the read grant only; saying "join the
    // App" would send them to something they already have.
    if (auth.userId && (await participantAppIds(db, auth, { includeMemberships: true })).includes(memory.appId)) {
      return ' You participate in this memory\'s App but hold only a read grant on it; writing needs a write grant (a read-write item role or the App\'s write access).';
    }
    return ' This memory belongs to an App: writing it needs participation in that App (hadron_list_apps, then hadron_set_active_app).';
  }
  if (memory.class === 'group') {
    return ' Writing a group memory needs a MemoryMember writer or owner grant on it.';
  }
  if (memory.organizationId && auth.userId) {
    const member = await db.orgMember.findFirst({
      where: { organizationId: memory.organizationId, userId: auth.userId, ...LIVE_ORG_MEMBERSHIP },
      select: { role: true },
    });
    if (member && (ROLE_ORDER_FOR_WRITE[member.role] ?? -1) < ROLE_ORDER_FOR_WRITE.CONTRIBUTOR) return ` Your org role is ${member.role}; writing org memories needs CONTRIBUTOR or above.`;
  }
  return '';
}
