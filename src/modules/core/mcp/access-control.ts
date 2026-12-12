import { personalAppKeyReadIds } from '../../platform/lib/auth/personalAppKeyRead.js';
import { isPureAppKeyShape } from '../../auth/lib/auth/pureAppKeyShape.js';
import { mayBeOwnAppMemory, ownAppMemoryIds } from '../../platform/lib/appOwnMemory.js';
import { grantReadReachFor } from '../../platform/lib/grants/readGrant.js';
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

import type { Memory, PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { isAppSelectableBy } from '../../auth/auth/user-app-resolution.js';
import { getOrgReadableMemoryIds } from '../lib/auth/orgReadableMemory.js';
import { getOrgWritableMemoryIds } from '../lib/auth/orgWritableMemory.js';
import { sessionScopedMemoryIds } from '../../platform/lib/auth/sessionScopedMemoryIds.js';
import { LIVE_ORG_MEMBERSHIP } from '../../auth/lib/auth/liveOrgMembership.js';
import { isRunPrincipal } from '../../auth/lib/auth/runPrincipal.js';
import { isForeignUserHolding, isUserHolding } from '../lib/auth/userHolding.js';
import { mcpRequestSessionContext } from '../../auth/mcp/requestSession.js';
import { publicKnowledgeAmong, readsPublicKnowledgeWithoutUser } from '../lib/auth/publicKnowledgeRead.js';
import { userlessRunHoldsMemoryWriteGrant } from '../../platform/lib/grants/writeGrant.js';
import type { WriteDestination } from '../lib/auth/writeDestination.js';
import { isInstallMemoryRow } from '../lib/auth/installMemoryRow.js';
import { memoryAccessRules } from '../lib/auth/memoryAccessRules.js';
import type { StrictOwnerHoldBatch } from '../needs.js';
import { isAppTenantRow } from '../lib/auth/appIdTenant.js';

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
  for (const [memoryId, level] of await memoryAccessRules().appIdReach.reach({ db, caller: auth })) {
    const existing = access.get(memoryId);
    if (!existing || (existing === 'READ_ONLY' && level === 'READ_WRITE')) {
      access.set(memoryId, level);
    }
  }

  // The team-space read fold remains READ_ONLY for a pure App key. A USER who
  // participates in an App may also write generic nodes into its team space
  // and free-standing app memories; the Worker and session shapes stay out.
  if (auth.userId) {
    const participantIds = await memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth });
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
      const memberRows = await memoryAccessRules().personOwnedAppIdMembers.members({ db, caller: auth, rows: writable.map((r) => ({
        id: r.id, class: 'app', appId: r.appId, ownerUserId: r.ownerUserId, userMemoryOfAgentId: null,
      })) });
      for (const row of writable) {
        if (row.ownerUserId !== null && row.ownerUserId !== auth.userId && !memberRows.has(row.id)) continue;
        access.set(row.id, 'READ_WRITE');
      }
    }
    for (const id of await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth })) access.set(id, 'READ_WRITE');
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
    for (const id of await memoryAccessRules().installedRow.readable({ db, caller: auth })) access.set(id, 'READ_ONLY');
  }

  return access;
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
          !(await memoryAccessRules().strictOwnerHold.legacyRowHeld({ db, callAppId, userMemoryOfAgentId: memory.userMemoryOfAgentId }))
        ) {
          return false;
        }
      }

      // AgentSubscription check uses the memory's own Agent (chk_memory_personal_agent_id
      // guarantees `userMemoryOfAgentId` is non-null for personal-class rows
      // created post-023; legacy null rows already denied above).
      if (directMemoryOwner(auth, memory.userId)) return true;
      if (!memory.userMemoryOfAgentId || !memory.userId) return false;
      if (!(await memoryAccessRules().strictOwnerHold.ownerHolds({ db, userId: memory.userId, userMemoryOfAgentId: memory.userMemoryOfAgentId }))) return false;
    }
    return true;
  }

  // spec 047: user-owned non-personal memories are owner-only, except a
  // Worker's working memory also admits its current holder. The shared Worker
  // gate checks the live casting, row shape, and matching App tenant owner.
  if (memory.ownerUserId !== null) {
    if (auth.userId === memory.ownerUserId) return true;
    // #1764: and the team space of a user-owned App admits that App's members.
    if (await memoryAccessRules().personOwnedAppIdMembers.isMember({ db, caller: auth, row: { id: memoryId, ...memory }, hold: true })) return true;
    // #2206 case 2 (cor:dmo:050:13): a user-owned Agent's system memory is also written by whoever manages the Agent,
    // which includes platform admins. Only that row; every other user-owned memory stays the owner's.
    if (memory.class === 'system' && await memoryAccessRules().definitionManagers.manages({ db, caller: auth, memoryId })) return true;
    return memory.class === 'app' &&
      (await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth })).includes(memoryId);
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
      return (await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth })).includes(memoryId);
    }
    if (memory.userMemoryOfAgentId !== null) {
      return auth.roles?.includes('ADMIN') === true || auth.roles?.includes('OWNER') === true;
    }
    if (auth.roles?.includes('ADMIN') || auth.roles?.includes('OWNER')) return true;
    if (!auth.userId || !memory.appId) return false;
    return (await memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth })).includes(memory.appId);
  }

  // A bound pure App key cannot use a role shortcut to leave its session.
  // The scoped map gives non-app memories read reach at most.
  if (auth.appId && auth.sessionId && !auth.userId) return false;

  // #2206 case 1 (cor:dmo:050:13): an org-owned Agent's system memory is written by whoever manages the Agent, the
  // org's ADMINs and OWNERs, on every transport and with or without a selected App. App participation is not
  // management, and the access map below never grants this write.
  if (memory.class === 'system' && await memoryAccessRules().definitionManagers.manages({ db, caller: auth, memoryId })) return true;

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

interface MemoryReadRowOptions extends MemoryGateOptions {
  access?: Map<string, string>;
  workerMemoryIds?: ReadonlySet<string>;
  /** #6153: a batch's answers to the strict owner's hold (`strictOwnerHold.batch`), loaded once for the batch. */
  strictOwnerHold?: StrictOwnerHoldBatch;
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
  if (isInstallMemoryRow(memory)) return (await memoryAccessRules().installedRow.audience({ db, caller: auth, row: memory })).read;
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
        const installed = opts.strictOwnerHold
          ? opts.strictOwnerHold.legacyRowHeld(memory.userMemoryOfAgentId)
          : await memoryAccessRules().strictOwnerHold.legacyRowHeld({ db, callAppId, userMemoryOfAgentId: memory.userMemoryOfAgentId });
        if (!installed) return false;
      }

      if (directMemoryOwner(auth, memory.userId)) return true;
      if (!memory.userMemoryOfAgentId || !memory.userId) return false;
      const holds = opts.strictOwnerHold
        ? opts.strictOwnerHold.ownerHolds(memory.userMemoryOfAgentId)
        : await memoryAccessRules().strictOwnerHold.ownerHolds({ db, userId: memory.userId, userMemoryOfAgentId: memory.userMemoryOfAgentId });
      if (!holds) return false;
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
    if (await memoryAccessRules().personOwnedAppIdMembers.isMember({ db, caller: auth, row: memory })) return true;
    return memory.class === 'app' &&
      (opts.workerMemoryIds ?? new Set(await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth }))).has(memory.id);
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
    ? new Set(await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth })) : undefined;
  // #5423: the two pure-key arms of the row gate, judged once for the whole batch instead of once per row. Each is the same
  // function over the same candidate ids, so a row is admitted exactly when the per-row call would have admitted it.
  const grantReachIds = memories.length > 0 && isPureAppKeyShape(auth)
    ? await grantReadReachFor(db, auth, memories.map((memory) => memory.id)) : undefined;
  const personalAppKeyIds = memories.some(memory => memory.class === 'personal')
    ? new Set(await personalAppKeyReadIds(db, auth)) : undefined;
  const ownCandidates = memories.filter((memory) => mayBeOwnAppMemory(auth, memory));
  const ownAppIds = ownCandidates.length
    ? await ownAppMemoryIds(db, auth, ownCandidates.map((memory) => memory.id)) : undefined;
  // #6153: the strict owner's hold, loaded once for the batch by the rule `strictOwnerHold` (core/needs.ts).
  const strictOwnerHold = auth.appId && auth.userId
    ? await memoryAccessRules().strictOwnerHold.batch({ db, appId: auth.appId, userId: auth.userId, rows: memories })
    : undefined;

  const readable = new Set<string>();
  for (const memory of memories) {
    if (
      await canReadMemoryRow(db, auth, memory, {
        access,
        workerMemoryIds,
        strictOwnerHold,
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
    if (auth.userId && (await memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth })).includes(memory.appId)) {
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
