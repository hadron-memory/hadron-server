import { endHeldGrants } from '../../../lib/grants/departure.js';
import { personalOrgAgentServeAllowed } from '../../../lib/auth/personalOrgAgentInstall.js';
import { requireWorkerReadAccess, locateTeamAgent, forbidden, appNotFound, resolveAppRefConcealed, isAppGateRefusal, isAppRefResolutionFailure, type AppRow } from '../../../lib/auth/workerRead.js';
export { requireWorkerReadAccess, locateTeamAgent, ROLES_BRANCH_PREFIX } from '../../../lib/auth/workerRead.js';
import { listAppInstallations, resolveAppInstallation, resolveUnfilteredAppInstallation, lockAppInstallation } from '../../../lib/appInstallations.js';
import { lockStaffingAct } from '../../../lib/auth/staffingAct.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { requireInstructedAct, sameActPrincipal, type ActAdmission, type StaffActAdmission, type ActInstruction } from '../../../lib/auth/instructedAct.js';
import { readActInstruction, admitAppManagement, lockInstructedActRows } from './resolvers.instruction.js';
import { appendWorkerSignatureInstructionEvent, appendStaffingInstructionClaim, staffingActActor, staffingInstruction } from '../../../../proj/lib/agentTasks/events.js';
import { reservedTeamPrefix } from '../../../lib/teamTagSnapshot.js';
// Workers — #974 (re-cut): the named casting of an installed Agent into an
// App (cor:dmo:050:11, cor:agt:020:01/:02). A persona is universal DRESSING on
// an Agent (`personaRole` and its compiled boot prompt); the Worker is the
// local named identity ("Iris") that does attributable work. `castWorker`
// supersedes `createTeamPersona`'s minting semantics: it no longer mints an
// Agent at all — it casts an EXISTING installed agent under a name, allocating
// that name against the `workers_app_name_uniq` constraint (the allocation
// primitive; cor:agt:020:02). #1677 adds a serialized Unicode confusable
// check at casting; it creates no lease and preserves existing identities.
//
// Cast lists stay ergonomics, never gates (cor:agt:020:01): role definitions
// and name registers remain CONTENT in the Team Agent's system memory
// (`roles:<role>` nodes, `data.names`), read at CASTING time — and only when
// the caller names no explicit worker name. Casting with an explicit name
// needs no Team Agent at all.
import { effectiveModelGroups, matchingModelGroupNames, type EffectiveModelGroup } from '../../../../proj/lib/agentTasks/modelGroups.js';
import { servedPromptOwnerFields } from './resolvers.servedPrompt.js';
import { renderLintWarnings } from '../../../lib/bootPromptLint.js';
import { bootPromptRefusal } from '../../../lib/bootPrompt/refusal.js';
import { previewServedBootPrompt, readRecordedRevisionContent, recordServedPrompt, resolveServedBootPrompt, type PageServedMemo, type ServeTarget } from '../../../lib/bootPrompt/serve.js';
import { normalizeFamily, tierOf } from '../../../../proj/lib/agentTasks/family.js';
import { workerRunRecordOf, type WorkerRunRecord } from '../../../../proj/lib/agentTasks/runSettings.js';
import { appStopSignalLive, lockStopFence } from '../../../../team/lib/stopSignals/state.js';
import { reconcileStopCoverage } from '../../../../team/lib/stopSignals/lifecycle.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { GraphQLError } from 'graphql';
import { WORKER_SIGNATURE_DEFAULTS, normalizeWorkerSignature, withWorkerSignatures } from '../../../lib/workerSignature.js';
import { assertWorkerNameNotConfusable, lockWorkerNames } from '../../../lib/workerName.js';
import {
  GeneratedNameTooLongError, GeneratedTickerLimitError, GeneratedTickerNameTakenError,
  endGeneratedTickersForWorker, instantiateAgentTickerTemplates, planGeneratedTickers,
  GeneratedAgentNotInstalledError, lockAgentTemplates,
} from '../../../../team/lib/tickers/agentTickerTemplates.js';
import { lockAppTickers, enumReasons, alarmReasonsOf } from '../../../../team/api/graphql/schema/resolvers.ticker.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import {
  AgentNotFoundError, WorkerNotFoundError,
  AmbiguousUserRefError,
  UserNotFoundError,
} from '../../../../../shared/lib/entityRef/errors.js';
import { isEmailUserRef, resolveUserRefOrEmail } from '../../../../auth/lib/entityRef/userRef.js';
import { mintMemoryUrnV2 } from '../../../../core/lib/mintMemoryUrnV2.js';
import { portalUrlForUrn } from '../../../../../shared/lib/portalUrl.js';
import { lintWorkerFields, pageLintWarnings } from '../../../lib/bootPromptLint.js';
import { normalizeUrnForLookup, hasSchemePrefix, parseUrnV2 } from '../../../../../shared/lib/urn.js';
import { RESERVED_WORKER_MENTION_TOKENS, mentionTokenOf } from '../../../lib/mentionToken.js';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { refHasUnstorableChars } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { nextFreeWorkerSlug } from '../../../lib/workerSlug.js';
import {
  resolveWorkerRef as resolveWorkerRefId,
} from '../../../lib/entityRef/workerRef.js';
import { composeWorkerUrn } from '../../../../../shared/lib/entityRef/workerUrn.js';
import {
  getMemoryEncryptionInfo,
  decryptNodeFields,
} from '../../../../core/lib/nodeCrypto.js';
import { applyPlatformVariables, applyRecordedVariables, type PlatformVariableValues } from '../../../lib/personaDescription.js';
// Spec 049 Phase 6 — the register block, derived data through one composition point.
import { renderDerivedBlocks, resolveRegister, type RegisterPageShare } from '../../../../team/lib/resolveRegister.js';
import {
  newestHandoff,
  handoffSessionId,
  continuityStatusOf,
} from '../../../../team/lib/workerHandoff.js';
import { resolveMemoryRoot } from './chat-scope.js';
import { idleCutoffs, toNaiveUtc } from '../../../lib/sessionActivity.js';
import { openSessionPlacement } from '../../../lib/sessionPlacement.js';
import { loadWorkerCheckStatuses, type WorkerCheckStatus } from '../../../lib/workerCheckStatus.js';
import { userUrn } from '../../../../auth/lib/userHandle.js';
import { canSeeUserPersonalFields } from '../../../../auth/lib/auth/userVisibility.js';
import { participantAppWhere } from '../../../lib/auth/appParticipation.js';
import { castTeamChoice, teamPlacement, type CastTeamArgs } from '../../../lib/workerTeamChoice.js';
import { lockAppReportsTo, writeReportsTo } from '../../../lib/workerReportsTo.js';
import { deletePristineGeneratedTickers, miscastHasReferences, workerCensusTransactionTimeoutMs, WorkerCensusIncompleteError } from '../../../lib/workerMiscastRepair.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { runMayReadTeam } from '../../../../proj/lib/auth/runTeamRead.js';
import { managesApp, lockAppManagerMemberships } from '../../../lib/auth/appManagement.js';
import { withAuthorizedTx, liveTxContext } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { recordInEffect } from '../../../../proj/lib/agentTasks/availability.js';
import { resolveTaskActor, type TaskApp } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { tickBatch } from '../../../../team/api/graphql/schema/tickBatch.js';
import type { AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { appendWorkerCastEvent, appendWorkerCastingEvent, appendWorkerDeletedEvent, appendWorkerRetiredEvent, eventActor } from '../../../../proj/lib/agentTasks/events.js';
import { assertCastable, provisionCastGrants, requireWorkerAgentRole, workerAgentNotInstalled } from '../../../lib/workerCasting.js';
import { lockWorkersForAssignment } from '../../../lib/agentTasks/workerLock.js';
import { workerTerminalView, type StoredWorkerTerminal } from '../../../../team/lib/workerTerminal.js';
import {
  type Context,
  requireOrgRole,
  requireAppRead,
  requireReadableAgent,
  isPlatformAdmin,
  safeCanonicalUrn,
  isMemoryReadableCached,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { isNonReaderAppMember } from './resolvers.helpers.app.js';

/**
 * #4809 (cor:dmo:050:11): the census ran out of its bound. Its own code, never `WORKER_IN_USE` (no reference was found):
 * the delete is refused, nothing is written, and the caller may retry or retire. Same on both doors.
 */
const censusIncomplete = (workerId: string) => new GraphQLError('The reference check for this worker did not finish in time, so it was not deleted. Retry later, or retire the worker instead.', {
  extensions: { code: 'WORKER_CENSUS_INCOMPLETE', workerId },
});

/**
 * Backstop on slug-race retries in `castWorker` (#991). Not an allocation
 * budget — see `createWithSlug` for why it must sit far above any plausible
 * concurrent-cast count rather than at a handful.
 */
const SLUG_RACE_RETRY_LIMIT = 50;

/**
 * Staffing gate (inherited from #935's persona-mint lean): casting, retiring,
 * and hard-deleting a Worker are everyday team acts, so the bar sits below
 * org ADMIN. May staff:
 *   - an org member with CONTRIBUTOR+ on the App's org,
 *   - an AppMember of the App whose role is not (case-insensitively)
 *     'reader' (#952's shared predicate), or
 *   - the owner of a user-owned App (strictly owner-only, spec 047).
 *
 * Principal shapes (findings:auth-appid-credential-vs-selection): a PURE
 * App-key principal (appId, no userId) is DENIED — staffing is a human act.
 * A hybrid user+selection principal is judged solely on the USER's own
 * rights. Impersonation sessions are read-only support views — never staff.
 */
async function requireWorkerStaffAccess(ctx: Context, app: AppRow): Promise<void> {
  // #3977 (V58): this gate answers FORBIDDEN, so it is only ever reached by a caller who CAN reach the App: every
  // caller decides reach first with `requireWorkerReadAccess` (the cast target, `admitWorkerStaffAct`, the
  // in-transaction recheck, and the worker-ref surfaces through `resolveReadableWorkerRef`). Staffing is a subset
  // of the read audience.
  if (ctx.impersonation) throw forbidden();
  if (!ctx.userId) throw forbidden();
  if (app.ownerUserId !== null) {
    // spec 047: user-owned entities are strictly owner-only —
    // findings:org-xor-owner-null-comparison-bypass: branch on the ownership
    // class BEFORE comparing owner columns.
    if (ctx.userId === app.ownerUserId) return;
    throw forbidden();
  }
  if (app.organizationId !== null) {
    try {
      await requireOrgRole(ctx, app.organizationId, 'CONTRIBUTOR');
      return;
    } catch (e) {
      // requireOrgRole signals denial with a FORBIDDEN GraphQLError whose message
      // is 'Forbidden' (#1493), which this match still catches; anything
      // else (a DB failure inside the membership lookup) must propagate rather
      // than read as "not a member" (review:narrow-catch-blocks).
      if (!(e instanceof Error && e.message === 'Forbidden')) throw e;
      // fall through to the AppMember path
    }
    if (await isNonReaderAppMember(ctx, app)) return;
  }
  throw forbidden();
}

/** #3308: opt-in narrowing at staffing doors only; no-op updateWorker keeps requireWorkerStaffAccess. */
async function admitWorkerStaffAct(
  ctx: Context, scope: AppRow, instruction?: ActInstruction | null, expected?: StaffActAdmission, lock = false, spend = true,
): Promise<StaffActAdmission> {
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: scope.id } });
  // #3977: reach is decided before any step that differs for an existing App (a deleted App is unreachable).
  try { await requireWorkerReadAccess(ctx, app); } catch (e) {
    // See the instructed-act note below: a holder who lost reach is FORBIDDEN as before (#3599).
    if (instruction && e instanceof GraphQLError && e.extensions?.code === 'APP_NOT_FOUND') throw forbidden();
    throw e;
  }
  if (app.organizationId !== scope.organizationId || app.ownerUserId !== scope.ownerUserId) throw forbidden();
  const admission = await requireInstructedAct(ctx, app.id, instruction,
    async () => {
      try { await requireWorkerStaffAccess(ctx, app); } catch (e) {
        // An instructed act is judged on the HOLDER's authority, not as an outsider's probe: a holder who lost reach
        // since the first admission is refused FORBIDDEN as before (#3599); only a direct caller gets the not-found.
        if (instruction && e instanceof GraphQLError && e.extensions?.code === 'APP_NOT_FOUND') throw forbidden();
        throw e;
      }
      return true;
    }, readActInstruction, forbidden,
    { name: 'workers.staff', lock, spend });
  if (expected && !sameActPrincipal(expected, admission)) throw forbidden();
  return admission;
}

/**
 * #1149 — the PROFILE tier's entry gate (hrn:node:hadronmemory.com:specs:cor:dmo:050:11,
 * "Who may see a worker"; hadron-concept D-2026-08-25-007). A worker signs its
 * output with a link to its page, so anyone who meets that output must be able
 * to open it: any signed-in user who NAMES one worker (id, URN, link) may read
 * its profile. Holger ruled no per-App opt-out in v1 (2026-10-27, team chat
 * #39369), so nothing here consults the App beyond its lifecycle.
 *
 * Admits a superset of `requireWorkerReadAccess`, never a different set:
 *   - a deleted App refuses for everyone (an uninstalled one stays legible);
 *   - a support-impersonation session reaches only the App's own org, as in
 *     the participant gate;
 *   - a principal with no user reads only its own App's staff (the App key);
 *   - a run principal is the App's automation acting under a user's id, not a
 *     person who met the worker's output, so it gets only the participant gate
 *     (another App's run is refused like another App's key);
 *   - every other user principal is admitted.
 *
 * This gate opens ONLY the profile. Every working-state field keeps its own
 * `maySeeWorkerInternals` mask, `agent` keeps the Agent's own gate, and no list
 * (roster, `workers`, the name form) calls this: the profile is reached by
 * naming a worker, never by enumerating an App.
 */
export async function requireWorkerProfileAccess(ctx: Context, app: AppRow): Promise<void> {
  if (app.deletedAt) throw forbidden();
  if (ctx.impersonation) {
    if (app.organizationId === null || app.organizationId !== ctx.impersonation.orgId) {
      throw forbidden();
    }
  }
  if (!ctx.userId || isRunPrincipal(ctx)) {
    // The profile surface keeps its own FORBIDDEN contract (#3977 leaves the profile-link exception alone; its
    // callers collapse it into the worker-not-found answer): the participant gate's not-found answer maps back.
    try {
      return await requireWorkerReadAccess(ctx, app);
    } catch (e) {
      if (e instanceof GraphQLError && e.extensions?.code === 'APP_NOT_FOUND') throw forbidden();
      throw e;
    }
  }
}

/**
 * Batch form of the worker-read audience, as a `where` over workers. Ordinary
 * user principals delegate to the shared App-participation predicate
 * (`participantAppWhere`, the builder `participantAppIds` itself runs) rather
 * than spelling its AppMember / org-CONTRIBUTOR / user-owner arms again.
 * The two caller-specific arms stay here: a pure App key reaches only itself,
 * while a platform admin reaches every org App plus their own user-owned Apps.
 *
 * Every arm is a RELATION filter, not an id list (#1347 review): as id lists
 * the platform arm materialized every org App on the server, and an org
 * CONTRIBUTOR's every App of the org, into `appId IN (…)`. The differential test in
 * resolvers.worker.test.ts pins every arm to `requireWorkerReadAccess`.
 */
async function workerReadableWhere(ctx: Context): Promise<Prisma.WorkerWhereInput> {
  if (!ctx.userId) {
    // #3360: a userless run reaches its own App only under its automation's grant, the same arm
    // `requireWorkerReadAccess` applies; a key reaches its own App unconditionally.
    if (isRunPrincipal(ctx)) {
      const app = ctx.appId ? await ctx.db.app.findUnique({ where: { id: ctx.appId }, select: { id: true, organizationId: true, deletedAt: true } }) : null;
      return { appId: { in: app && await runMayReadTeam(ctx, app) ? [app.id] : [] } };
    }
    return { appId: { in: ctx.appId ? [ctx.appId] : [] } };
  }
  if (!isPlatformAdmin(ctx)) {
    const apps = await participantAppWhere(ctx.db, ctx, {
      includeMemberships: true,
      // Worker history remains legible after uninstall; this surface lists
      // current holds from that retained roster too.
      includeUninstalled: true,
    });
    return apps ? { app: { is: apps } } : { id: { in: [] } };
  }
  // `participantAppIds` deliberately omits the platform-role arm because its
  // existing consumers answer admins above their fold. Supply that caller arm
  // here while preserving strict ownership for user-owned Apps.
  return {
    app: {
      is: {
        OR: [
          ...(ctx.impersonation ? [] : [{ ownerUserId: ctx.userId }]),
          ctx.impersonation
            ? { organizationId: ctx.impersonation.orgId }
            : { organizationId: { not: null } },
        ],
      },
    },
  };
}

type WorkerRow = {
  id: string;
  appId: string;
  agentId: string;
  name: string;
  slug: string;
  role: string | null;
  signature: string;
  trailer: string;
  memoryId: string | null;
  retiredAt: Date | null;
  /** #1050 — the human holding this name, and since when. */
  heldByUserId: string | null;
  heldAt: Date | null;
};

/**
 * Resolve a workerRef to its row — a Worker id or an
 * `hrn:worker:<root>:<app-slug>:<worker-slug>` URN (#991), via the shared
 * `resolve<Entity>Ref` helper (cor:api:140) so the ref grammar has ONE
 * definition rather than a per-resolver copy that drifts.
 *
 * Identity only, and never exported: callers go through
 * `resolveReadableWorkerRef`, which adds the App read gate with denial and
 * absence collapsed (#1742).
 */
async function resolveWorkerRefRow(ctx: Context, workerRef: string): Promise<WorkerRow> {
  let id: string;
  try {
    ({ id } = await resolveWorkerRefId(ctx.db, workerRef));
  } catch {
    // A malformed URN, an unresolvable App, and an absent worker collapse to
    // one refusal — no existence oracle.
    throw workerNotFound(workerRef);
  }
  const worker = await ctx.db.worker.findUnique({
    where: { id },
    select: {
      id: true,
      appId: true,
      agentId: true,
      name: true,
      slug: true,
      role: true,
      signature: true,
      trailer: true,
      memoryId: true,
      retiredAt: true,
      heldByUserId: true,
      heldAt: true,
    },
  });
  if (!worker) throw workerNotFound(workerRef);
  return worker;
}

/**
 * The one refusal for a worker the caller may not know about: absent, or in an
 * App they cannot read (#1742). Exported so other workerRef surfaces (#1937,
 * session start) answer with this exact envelope instead of a second copy.
 */
export function workerNotFound(workerRef: string): GraphQLError {
  return new GraphQLError('Worker not found.', {
    extensions: { code: 'WORKER_NOT_FOUND' }, // #5168: the caller's ref is not relayed
  });
}

/**
 * #1742 — resolve a workerRef AND gate the worker's App for reading, with a
 * denial answered exactly like an absent worker (same code, message and
 * extensions, from `workerNotFound`).
 *
 * Resolving first and gating second is safe only if the two refusals are
 * indistinguishable. Before this, each caller gated the resolved row's App on
 * its own and refused FORBIDDEN, so an outsider could guess
 * `hrn:worker:<org>:<app>:<name>` and read existence off the error code. Every
 * workerRef surface in this module now comes through here, so there is one
 * collapse rather than one per resolver.
 *
 * What a caller gets past this gate, it may refuse however it likes: a reader
 * of the App already sees the roster, so a staff mutation's FORBIDDEN tells
 * them nothing new.
 *
 * NARROW catch, the #1019 convention (`resolveWorkerIdByNameGated` above):
 * only the gate's expected FORBIDDEN collapses. A database failure inside the
 * participation lookup propagates, because reporting an outage as a missing
 * worker misleads exactly the caller who needs the truth.
 */
export async function resolveReadableWorkerRef(
  ctx: Context,
  workerRef: string,
): Promise<{ worker: WorkerRow; app: AppRow }> {
  const worker = await resolveWorkerRefRow(ctx, workerRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: worker.appId } });
  try {
    await requireWorkerReadAccess(ctx, app);
  } catch (e) {
    if (!isAppGateRefusal(e)) throw e;
    throw workerNotFound(workerRef);
  }
  return { worker, app };
}

/**
 * #1149 — `resolveReadableWorkerRef` for the PROFILE tier: the same resolve and
 * the same collapse of a denial into `workerNotFound`, judged by
 * `requireWorkerProfileAccess`. Only the reads that name ONE worker for its
 * profile (`Query.worker` by id or URN) come through here; every mutation and
 * every working-state surface keeps `resolveReadableWorkerRef`.
 */
async function resolveProfileWorkerRef(ctx: Context, workerRef: string): Promise<WorkerRow> {
  const worker = await resolveWorkerRefRow(ctx, workerRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: worker.appId } });
  try {
    await requireWorkerProfileAccess(ctx, app);
  } catch (e) {
    if (!isAppGateRefusal(e)) throw e;
    throw workerNotFound(workerRef);
  }
  return worker;
}

/**
 * Which of `names` are TAKEN in the App — judged by the DATABASE's `lower()`,
 * the exact expression `workers_app_name_uniq` indexes (`(app_id,
 * lower(name))`, post-push.sql), never ECMAScript `toLowerCase()` (#985
 * review, Codex P2: the two diverge under locale-sensitive case folding —
 * dotted capital I and friends — so a JS-folded set can call a name free
 * that the very next cast refuses with WORKER_NAME_TAKEN, no race involved).
 * Returns input spellings → holding worker id; retirement never frees a name,
 * so retired workers count. ONE definition — the preview and the teamRoles
 * free/taken column both consult it, so no verdict can disagree with the
 * constraint.
 */
export async function takenWorkersByName(
  db: Pick<Context['db'], '$queryRaw'>,
  appId: string,
  names: string[],
): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const rows = await db.$queryRaw<{ cname: string; wid: string }[]>`
    SELECT c.name AS cname, w.id AS wid
    FROM unnest(${names}::text[]) AS c(name)
    JOIN workers w ON w.app_id = ${appId} AND lower(w.name) = lower(c.name)`;
  return new Map(rows.map((r) => [r.cname, r.wid]));
}

/**
 * Resolve a worker NAME to its id within one App (#990) — the ergonomic handle
 * a human already knows ("Iris"), for surfaces that carry App context.
 *
 * Judged with the DATABASE's `lower()`, the exact expression
 * `workers_app_name_uniq` indexes — never ECMAScript `toLowerCase()`, whose
 * locale-sensitive folding diverges on dotted capital I and friends, so a
 * JS-folded lookup could miss the very row the constraint says owns the name
 * (the `takenWorkersByName` rule, #985 review).
 *
 * Ambiguity is impossible: the name is unique per App, case-insensitively. A
 * RETIRED worker resolves here — its name stays reserved (cor:agt:020:02), so
 * the honest answer for "Iris" is that row; the caller then refuses the
 * BINDING with the specific `WORKER_RETIRED`, which is far more useful than
 * "not found" for a name the user can see in the roster.
 *
 * Identity only. This function answers "does this App have an Iris?", which is
 * a fact about the roster — so every caller MUST apply the staff read gate
 * (`requireWorkerReadAccess`) BEFORE calling it, or it becomes an existence
 * oracle over another tenant's staff.
 */
export async function resolveWorkerIdByName(
  db: Context['db'],
  appId: string,
  name: string,
): Promise<string | null> {
  const trimmed = name.trim();
  if (trimmed === '') return null; // blank is absent (cor:agt:020:02)
  // #4971: a NUL or lone surrogate names nothing (no stored name holds one); Postgres would reject it as a
  // query parameter and the lookup would surface as a driver fault instead of the absent answer.
  if (refHasUnstorableChars(trimmed)) return null;
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM workers
    WHERE app_id = ${appId} AND lower(name) = lower(${trimmed})
    LIMIT 1`;
  return rows[0]?.id ?? null;
}

/** #1597: authorized, live-App NAME discovery for a bind with no App context.
 * Reuses the participation set and point gate (hrn:node:hadronmemory.com:specs:cor:agt:020:00).
 * No name query runs for a denied App; hold/liveness decisions remain with startSession.
 */
export async function resolveWorkerBindCandidatesByName(ctx: Context, name: string) {
  if (!ctx.userId || ctx.impersonation || isRunPrincipal(ctx)) return [];
  const participant = await participantAppWhere(ctx.db, ctx, { includeMemberships: true });
  // The existing point gate admits platform administrators to live org Apps,
  // never to another person's user-owned App merely by platform role.
  const apps = await ctx.db.app.findMany({
    where: {
      deletedAt: null, uninstalledAt: null,
      OR: [
        ...(participant ? [participant] : []),
        ...(isPlatformAdmin(ctx) ? [{ organizationId: { not: null }, organization: { is: { deletedAt: null } } }] : []),
      ],
    },
    select: { id: true, name: true, urn: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
    orderBy: [{ urn: 'asc' }, { id: 'asc' }],
  });
  // #2346: one set-oriented query narrows the reachable Apps to those with a
  // live worker of this name, judged by the database's lower() (the expression
  // `workers_app_name_uniq` indexes, as `resolveWorkerIdByName`). This is an
  // internal discovery step only: the read gate below still runs for every App
  // that matched before anything is returned, so a denied App stays
  // indistinguishable from an absent name and nothing is capped or sampled.
  const trimmed = name.trim();
  if (trimmed === '' || apps.length === 0) return [];
  const matched = await ctx.db.$queryRaw<{ app_id: string }[]>`
    SELECT app_id FROM workers
    WHERE app_id = ANY(${apps.map((a) => a.id)}::text[])
      AND lower(name) = lower(${trimmed})
      AND retired_at IS NULL`;
  const matchedAppIds = new Set(matched.map((r) => r.app_id));
  const candidates = [];
  for (const app of apps) {
    if (!matchedAppIds.has(app.id)) continue;
    try {
      await requireWorkerReadAccess(ctx, app);
    } catch (e) {
      if (!isAppGateRefusal(e)) throw e;
      continue;
    }
    const id = await resolveWorkerIdByName(ctx.db, app.id, name);
    if (!id) continue;
    const row = await ctx.db.worker.findFirst({
      where: { id, appId: app.id, retiredAt: null },
      select: { id: true, name: true, slug: true, role: true,
        heldBy: { select: { id: true, handle: true, githubUsername: true } } },
    });
    if (!row) continue;
    // #1764 restricts taking an unheld name, not rebinding one already held
    // by this caller. Holds survive role changes: omitting that identity could
    // silently choose and claim a different same-name worker (#1597 P2-1).
    if (app.ownerUserId !== null && app.ownerUserId !== ctx.userId &&
        row.heldBy?.id !== ctx.userId && !(await managesApp(ctx, app))) continue;
    let urn: string | null = null;
    try { urn = composeWorkerUrn(normalizeUrnForLookup(app.urn), row.slug); } catch { /* legacy unaddressable App: use worker id */ }
    candidates.push({ id: row.id, name: row.name, urn, role: row.role,
      app: { id: app.id, name: app.name, urn: safeCanonicalUrn('app', app.urn) }, holder: row.heldBy });
  }
  return candidates;
}

/**
 * Resolve a worker NAME within an App, with the staff read gate applied FIRST
 * (#990's ordering, extracted in #1015 so it has ONE definition).
 *
 * Returns the worker id, or `null` for every failure shape — App absent, App
 * soft-deleted, caller not admitted, no such name. Collapsing them is the
 * contract, not laziness: resolving a name answers "does this App have an
 * Iris?", a fact about the roster that the id/URN forms never have to disclose.
 * Gating AFTER the lookup, or distinguishing "forbidden" from "no such worker",
 * would leak roster membership to anyone who can guess a name. Callers map
 * `null` onto their own refusal, which must be the same one they emit for an
 * absent worker.
 *
 * Extracted because `startSession` and `Query.worker` both need it and a
 * hand-rolled copy in either would drift — the failure the first authorization
 * invariant names. What deliberately stays with the CALLER is the App LIFECYCLE
 * posture: starting a session in an uninstalled App is refused
 * (`APP_UNINSTALLED`), while READING a worker there is not — Worker rows outlive
 * their App's uninstall (cor:agt:020:02), so the roster stays legible.
 */
export async function resolveWorkerIdByNameGated(
  ctx: Context,
  appId: string,
  name: string,
): Promise<string | null> {
  const app = await ctx.db.app.findUnique({
    where: { id: appId },
    select: {
      id: true, name: true, urn: true, organizationId: true,
      ownerUserId: true, uninstalledAt: true, deletedAt: true,
    },
  });
  if (!app || app.deletedAt) return null;
  try {
    await requireWorkerReadAccess(ctx, app);
  } catch (e) {
    // NARROW catch (PR #1019 review, Copilot; review:narrow-catch-blocks, the
    // convention requireWorkerStaffAccess above already follows): collapse ONLY
    // the expected denial. `requireWorkerReadAccess` evaluates its shared App
    // predicate in the database, so a blanket catch turns a connection failure
    // inside that lookup into "no such worker" — an outage reported as a missing row,
    // on the exact surface whose whole contract is that absence and denial look
    // identical. Deliberately opposite reasoning to the collapse this function
    // exists for: hiding WHY a caller was refused is the point; hiding THAT the
    // database is down never is.
    if (!isAppGateRefusal(e)) throw e;
    return null;
  }
  return resolveWorkerIdByName(ctx.db, appId, name);
}

/**
 * #1726 — resolve a `reportsTo` target WITHIN the subject worker's App: its
 * id, URN or name. A worker of any other App answers exactly like a missing
 * one, WORKER_NOT_FOUND with no id, so the setter and the bind are never an
 * existence oracle across tenants (#1737 QA, Chip's P2). The caller has
 * already passed the App's worker read gate, which lists every worker here.
 */
export async function resolveReportsToTarget(ctx: Context, appId: string, ref: string): Promise<string> {
  const trimmed = ref.trim();
  let id: string | null = null;
  if (isId(trimmed) || hasSchemePrefix(trimmed)) {
    try {
      const resolved = (await resolveWorkerRefId(ctx.db, trimmed)).id;
      const row = await ctx.db.worker.findUnique({ where: { id: resolved }, select: { appId: true } });
      id = row?.appId === appId ? resolved : null;
    } catch {
      // A malformed URN, an unresolvable App and an absent worker collapse to
      // one refusal, as resolveWorkerRefRow does.
    }
  } else {
    id = await resolveWorkerIdByNameGated(ctx, appId, trimmed);
  }
  if (!id) throw new GraphQLError('Worker not found in this App', /* #5168: no ref quoted */ { extensions: { code: 'WORKER_NOT_FOUND' } });
  return id;
}

/** Cast-only fixed envelope; infrastructure failures are never absence. */
async function resolveCastReportingHead(ctx: Context, appId: string, ref: string): Promise<string> {
  const absent = () => new GraphQLError('Worker not found in this App.', { extensions: { code: 'WORKER_NOT_FOUND' } });
  if (isId(ref) || hasSchemePrefix(ref)) {
    try { return (await resolveWorkerRefId(ctx.db, ref, { scope: { appId } })).id; }
    catch (e) { if (e instanceof WorkerNotFoundError) throw absent(); throw e; }
  }
  const id = await resolveWorkerIdByNameGated(ctx, appId, ref);
  if (!id) throw absent();
  return id;
}

/** True when the refusal is the per-App name unique (`workers_app_name_uniq`). */
function isNameTaken(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError &&
    e.code === 'P2002' &&
    !isSlugTaken(e) &&
    /workers_app_name_uniq|app_id.*name|name/i.test(String(e.meta?.target ?? e.message))
  );
}

/**
 * True when the refusal is the per-App SLUG unique (`workers_app_slug_uniq`,
 * #991) — a lost race between two casts that derived the same base slug.
 *
 * Checked BEFORE `isNameTaken`, whose pattern is loose enough (`.../name/i`)
 * to also match a slug target: the slug column is derived from the name, so
 * Prisma's target string mentions neither reliably. Getting the order wrong
 * would report a private race as WORKER_NAME_TAKEN and make a caller abandon a
 * name that is in fact free.
 */
function isSlugTaken(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError &&
    e.code === 'P2002' &&
    /workers_app_slug_uniq|slug/i.test(String(e.meta?.target ?? e.message))
  );
}

/**
 * The typed `WORKER_HOLD_STALE` refusal (#1073) — the hold is not what the
 * caller asserted, so the release it described is not the release it would
 * perform.
 *
 * Carries the holder found NOW, because that is the fact a caller needs to
 * re-prompt with. Naming it discloses nothing new: the caller has already
 * passed `requireWorkerReadAccess`, through which `Worker.heldByUserId` is
 * readable anyway — the masking rule for that field applies to callers who fail
 * that gate, and they never reach here.
 *
 * `heldByUserId: null` means the name is unheld now.
 *
 * The wording states the FACT and stops there — it does not say the holder is
 * "someone else", nor that a release would be a force-release (PR #1084 review,
 * Copilot). Neither is knowable here: this throws before the holder is compared
 * to the caller, and the account now holding the name may well BE the caller —
 * a caller asserting `expectUnheld` who turns out to hold it themselves is the
 * plain case. Releasing then posts nothing and is not a force-release, so a
 * message claiming otherwise would send them to a confirmation they do not owe.
 * The client can decide the relationship itself; `heldByUserId` is right there
 * in the extensions and the caller knows its own id.
 */
const holdStale = (workerId: string, heldByUserId: string | null): GraphQLError =>
  new GraphQLError(
    heldByUserId
      ? 'The hold is not what you asserted: this name is currently held. Re-read the worker and decide again — the release you described is not the release this would perform.'
      : 'The hold is not what you asserted: this name is currently held by nobody, so there is nothing to release.',
    { extensions: { code: 'WORKER_HOLD_STALE', workerId, heldByUserId } },
  );

/** The typed WORKER_NAME_TAKEN refusal — the allocation contract's advance
 *  signal (cor:agt:020:02). */
function nameTaken(name: string, appId: string): GraphQLError {
  return new GraphQLError(
    `Worker name ${JSON.stringify(name)} is already taken in this App — a name binds to one casting forever, so pick another.`,
    { extensions: { code: 'WORKER_NAME_TAKEN', name, appId } },
  );
}

/**
 * App-scoped critical section for role-definition writes. The transaction is
 * a LOCK BRACKET: `fn` runs on other pool connections, so its node writes must
 * not wait on a row lock held here. A memory-row NO KEY UPDATE bracket worked
 * while the nested writes only needed FK KEY SHARE, but the encryption-flip
 * fence now takes FOR SHARE on that row. Use a dedicated advisory key to
 * serialize role writes without blocking their own Memory fence.
 *
 * #1050 — renamed from `withRegisterLock`. It no longer guards a name
 * register (there is none); what it still guards is a role DEFINITION write:
 * two concurrent creates of the same role would otherwise both pass the
 * TEAM_ROLE_EXISTS check and both write. Casting takes it in no mode at all
 * now — `workers_app_name_uniq` arbitrates a name atomically on its own.
 */
export async function withRoleWriteLock<T>(
  ctx: Context,
  systemMemoryId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return ctx.db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'role-write:' + systemMemoryId}))`;
      return fn();
    },
    // Generous: the bracket spans a full node write including the git mirror.
    { timeout: 30_000 },
  );
}


const MINT_RETRY_LIMIT = 3;

/**
 * Provision the Worker's casting-scoped working memory in the App's container
 * (cor:agt:020:01) — best-effort AFTER the casting exists: a failed provision
 * leaves `Worker.memoryId` null (the spec allows lazy provisioning) rather
 * than failing or compensating the cast. Identity is the `Worker.memoryId`
 * COLUMN, never the URN string (#723 / findings:shared-memory-identity-is-a-
 * column), so the urn is minted FLAT (`<root>:<app-slug>-<worker-slug>`,
 * aliased on collision) like every other memory — a multi-atom slug would
 * break node-URN round-tripping and 404 every portal link (the #723 lesson;
 * the slug convention is tunable per cor:agt:020:01).
 */
export async function provisionWorkerMemory(
  ctx: Context,
  app: AppRow,
  worker: { id: string; name: string; slug: string },
): Promise<string | null> {
  try {
    const appSlug = normalizeUrnForLookup(app.urn).split(':').pop() ?? app.urn;
    // #991: the STORED slug, not a re-derivation. Re-deriving would throw for a
    // name that slugifies to nothing (losing the working memory for a legally
    // cast worker), and could drift from the URN atom if the derivation ever
    // changes.
    const workerSlug = worker.slug;
    const root = await resolveMemoryRoot(ctx.db, {
      organizationId: app.organizationId,
      ownerUserId: app.ownerUserId,
      appUrn: app.urn,
    });
    for (let attempt = 0; ; attempt++) {
      const urn = await mintMemoryUrnV2(ctx.db, {
        root,
        desiredSlug: `${appSlug}-${workerSlug}`,
        authorRoot: worker.id.slice(0, 8),
      });
      try {
        // Memory create + Worker.memoryId attach in ONE transaction (PR #978
        // review — Copilot): a concurrent deleteWorker can observe
        // `memoryId: null`, hard-delete the never-used casting, and land the
        // worker.update on a vanished row — the rollback then takes the
        // just-created memory with it instead of leaving a permanent orphan.
        return await ctx.db.$transaction(async (tx) => {
          const created = await tx.memory.create({
            data: {
              organizationId: app.organizationId,
              // Owner XOR (`chk_memory_owner_xor`): follows the App's owner.
              ownerUserId: app.organizationId === null ? app.ownerUserId : null,
              urn,
              name: `${app.name} — ${worker.name} — working memory`,
              class: 'app',
              // 035-visibility-enum-cleanup: app-class visibility is NULL.
              visibility: null,
              appId: app.id,
              userId: null,
              createdBy: ctx.userId ?? null,
            },
            select: { id: true },
          });
          await tx.worker.update({
            where: { id: worker.id },
            data: { memoryId: created.id },
          });
          return created.id;
        });
      } catch (err) {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
          throw err;
        }
        // A urn clash — mint again and alias around the winner. Bounded so a
        // genuinely unwinnable clash surfaces rather than spinning.
        if (attempt >= MINT_RETRY_LIMIT) throw err;
      }
    }
  } catch (err) {
    console.warn(
      `[castWorker] working-memory provisioning failed for worker ${worker.id} — left for lazy provisioning:`,
      err,
    );
    return null;
  }
}

/** Argument shape shared by castWorker and its preview (#964). */
type CastArgs = CastTeamArgs & {
  appRef: string;
  instruction?: ActInstruction | null;
  agentRef?: string | null;
  role?: string | null;
  name?: string | null;
};

type CastTarget = {
  admission: StaffActAdmission;
  appId: string;
  app: AppRow & { deletedAt: Date | null };
  agent: { id: string; name: string; personaRole: string | null };
  workerRole: string;
  /** The role the caller passed (trimmed), or null: the cast re-checks it against the agent read in its transaction. */
  requestedRole: string | null;
  requestedName: string | null;
  choice: ReturnType<typeof castTeamChoice>;
  reportingHeadId: string | null;
};

/** R222 (cor:dmo:050:11): a cast takes the role of the agent it names; `role` may only repeat it. */
const roleOverrideRefused = (appId: string, agentRole: string | null, requested: string) => new GraphQLError(
  `A cast takes the role of the agent it names ("${agentRole ?? ''}"); it cannot be overridden. Omit role, or cast the agent that answers "${requested}".`,
  { extensions: { code: 'WORKER_ROLE_OVERRIDE_REFUSED', appId, agentRole } },
);

/**
 * The shared resolution HALF of casting (#964 — "single implementation" as a
 * server-code property): normalize the request, resolve + gate the App
 * (`requireWorkerStaffAccess` — the preview deliberately takes the SAME mint
 * gate, since a preview reveals a name the caller could mint anyway), and
 * resolve the agent being cast (explicit agentRef must be installed; else the
 * role picks the single installed agent whose `personaRole` matches — zero or
 * two-plus are typed refusals, never a guess). Everything after this —
 * allocation vs. projection — is the caller's half, so every typed refusal up
 * to allocation behaves identically under preview and cast.
 */
async function resolveCastTarget(ctx: Context, args: CastArgs, expectedAgentId?: string): Promise<CastTarget> {
  const { appRef, agentRef, role, name } = args;
  const choice = castTeamChoice(args);
  const roleNorm = (role ?? '').trim() || null;
  if (roleNorm !== null && roleNorm.includes(':')) {
    throw new GraphQLError('role must be a single loc atom (no ":").', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  // cor:agt:020:02 blank-is-absent: a whitespace-only name is no name.
  const requestedName = (name ?? '').trim() || null;
  // #1870 (Holger, 2026-10-13, #10579): a worker whose MENTION TOKEN is a
  // broadcast word would wake every registered destination on a reply to it,
  // so casting refuses such names — by token (Vera #10580), not raw name:
  // All, TEAM and All! all slug to 'all'/'team' and are refused, while a name
  // that merely contains the word ("teamster") is not. A validation refusal
  // like WORKER_NAME_REQUIRED; a worker already so named keeps the narrow
  // reply-exception of #1867 instead (cor:agt:020:04).
  if (requestedName && reservedTeamPrefix(requestedName)) throw new GraphQLError('Worker mention tokens starting with team. are reserved.', { extensions: { code: 'WORKER_NAME_RESERVED_TEAM_PREFIX' } });
  const token = requestedName != null ? mentionTokenOf(requestedName) : null;
  if (token != null && (RESERVED_WORKER_MENTION_TOKENS as readonly string[]).includes(token)) {
    throw new GraphQLError(
      `A worker named ${JSON.stringify(requestedName)} would mention-broadcast: its token @${token} routes a reply to every registered destination. Choose another name.`,
      { extensions: { code: 'WORKER_NAME_RESERVED', token } },
    );
  }

  // 1. Resolve the App (cor:api:140 — PK or URN) and gate.
  const { id: appId } = await resolveAppRefConcealed(ctx.db, appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: appId } });
  // #3977: can-reach is decided BEFORE the uninstalled refusal, which only an existing App can give.
  await requireWorkerReadAccess(ctx, app);
  if (app.uninstalledAt) {
    throw new GraphQLError('Cannot cast a worker in an uninstalled App.', {
      extensions: { code: 'APP_UNINSTALLED', appId },
    });
  }
  const admission = await admitWorkerStaffAct(ctx, app, args.instruction);
  let reportingHeadId: string | null = null;
  if (choice.kind === 'REPORTS_TO') {
    if (!(await managesApp(ctx, app))) throw new GraphQLError('Only whoever manages the App may name a reporting head at cast.', { extensions: { code: 'WORKER_REPORTS_TO_FORBIDDEN' } });
    // Ada36559 supersedes the dropped push-model S5/S7 dependency (#2138r4/#2130).
    // Standby is withdrawn and not planned (#3606); its stored column was dropped by #3701.
    reportingHeadId = await resolveCastReportingHead(ctx, appId, choice.ref);
    const head = await ctx.db.worker.findUniqueOrThrow({ where: { id: reportingHeadId }, select: { retiredAt: true } });
    if (head.retiredAt) throw new GraphQLError('A worker cannot report to a retired worker.', { extensions: { code: 'WORKER_REPORTS_TO_RETIRED', reportsTo: reportingHeadId } });
  }

  // 2. Resolve the agent being cast — installed in this App at cast time.
  let agent: CastTarget['agent'];
  if (agentRef && agentRef.trim() !== '') {
    // #1946 (ruling A): an absent Agent and one not installed here are ONE
    // answer, WORKER_AGENT_NOT_INSTALLED with no agentId, so the App's staff
    // learn only what is installed in their own App.
    const notInstalled = () => new GraphQLError(
      'agentRef must name an Agent installed in this App — casting requires the agent on the roster at cast time.',
      { extensions: { code: 'WORKER_AGENT_NOT_INSTALLED', appId } },
    );
    let id: string;
    try {
      ({ id } = await resolveAgentRef(ctx.db, agentRef.trim()));
    } catch (e) {
      if (e instanceof AgentNotFoundError) throw notInstalled();
      throw e;
    }
    const row = await resolveAppInstallation(ctx.db, appId, id);
    if (!row || row.agent.deletedAt) {
      if (expectedAgentId !== undefined && id !== expectedAgentId) throw castTargetChanged();
      // Raw membership may preserve the existing typed license refusal, but
      // must never supply identity metadata to an ordinary cast decision.
      const witness = await resolveUnfilteredAppInstallation(ctx.db, appId, id);
      if (witness?.installationKind === 'DERIVED') await assertCastable(ctx.db, app, id);
      throw notInstalled();
    }
    agent = row.agent;
  } else {
    if (!roleNorm) {
      throw new GraphQLError('Pass agentRef, or a role that identifies the installed agent to cast.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    const installed = await listAppInstallations(ctx.db, appId);
    // In-memory case-insensitive equality — never a LIKE-backed filter
    // (findings:prisma-string-filters-are-unescaped-like).
    const matching = installed.filter(r => (r.agent.personaRole ?? '').trim().toLowerCase() === roleNorm.toLowerCase());
    const rowMatches = matching.filter(r => r.installationKind === 'ROW');
    const matches = (rowMatches.length ? rowMatches : matching).map(r => r.agent);
    if (matches.length === 0) {
      throw new GraphQLError(
        `No installed Agent carries personaRole "${roleNorm}" — install the role-agent first, or pass agentRef.`,
        { extensions: { code: 'WORKER_AGENT_NOT_FOUND', appId, role: roleNorm } },
      );
    }
    if (matches.length > 1) {
      throw new GraphQLError(
        `More than one installed Agent carries personaRole "${roleNorm}" — pass agentRef to pick one. Candidates: ${matches
          .map((a) => `${a.name} (${a.urn})`)
          .join(', ')}.`,
        {
          extensions: {
            code: 'WORKER_AGENT_AMBIGUOUS',
            appId,
            role: roleNorm,
            candidates: matches.map((a) => ({ id: a.id, name: a.name, urn: a.urn })),
          },
        },
      );
    }
    agent = matches[0];
  }
  // Preserve S12's typed identity-drift refusal before #2458 looks up the
  // newly selected Agent's licence. The transaction was planned for the original.
  if (expectedAgentId !== undefined && agent.id !== expectedAgentId) throw castTargetChanged();
  // #2458 / R222: a cast takes its Agent's role; role selects, never overrides.
  if (agentRef && agentRef.trim() !== '' && roleNorm !== null && roleNorm.toLowerCase() !== (agent.personaRole ?? '').trim().toLowerCase()) {
    throw roleOverrideRefused(appId, agent.personaRole ?? null, roleNorm);
  }
  const { agent: castAgent } = await assertCastable(ctx.db, app, agent.id);
  const workerRole = requireWorkerAgentRole(castAgent);
  return { admission, appId, app: app as CastTarget['app'], agent, workerRole, requestedRole: roleNorm, requestedName, choice, reportingHeadId };
}

/** The typed refusal for a failure while a cast generates its tickers (#2024); anything else is not ours. */
function generatedTickerRefusal(e: unknown): GraphQLError | null {
  if (e instanceof GeneratedTickerLimitError) {
    return new GraphQLError(
      `${e.message} Delete a ticker, or ask whoever manages the App to raise the limit; nothing was cast.`,
      { extensions: { code: 'TICKER_LIMIT_REACHED', liveCap: e.liveCap, live: e.live, adding: e.adding } },
    );
  }
  if (e instanceof GeneratedAgentNotInstalledError) {
    return new GraphQLError(`${e.message}`, { extensions: { code: 'WORKER_AGENT_NOT_INSTALLED', appId: e.appId } });
  }
  if (e instanceof GeneratedTickerNameTakenError) {
    return new GraphQLError(`${e.message} Nothing was cast.`, { extensions: { code: 'TICKER_NAME_TAKEN', name: e.name } });
  }
  if (e instanceof GeneratedNameTooLongError) {
    return new GraphQLError(`${e.message} Nothing was cast.`, { extensions: { code: 'BAD_USER_INPUT', workerName: e.workerName } });
  }
  return null;
}

function castTargetChanged(): GraphQLError {
  return new GraphQLError('The cast target changed; retry the cast.', {
    extensions: { code: 'CAST_TARGET_CHANGED', retryable: true },
  });
}

export const workerMutations = {
  /**
   * castWorker — #974 (cor:dmo:050:11): cast an installed agent into the App
   * under a name. Opt-in, never requires a Team Agent (an explicit name skips
   * the register entirely); multiple castings of one agent per App are legal
   * (Iris and Henry, both `backend-engineer`). The agent must be installed in
   * the App AT CAST TIME; the Worker row survives a later uninstall
   * (cor:agt:020:02 — the name binds forever).
   *
   * Resolution (App gate, agent by ref or personaRole) is shared with
   * `castWorkerPreview` via `resolveCastTarget` (#964), so preview and cast
   * cannot drift.
   *
   * Name allocation: caller-supplied wins (one attempt — the typed
   * WORKER_NAME_TAKEN refusal IS the answer); else the Team Agent's cast-list
   * register for the role is walked first-to-last, relying on the
   * `workers_app_name_uniq` constraint as the atomic allocation primitive
   * (advance on WORKER_NAME_TAKEN, exhausted register is typed).
   */
  castWorker: async (_: unknown, args: CastArgs, ctx: Context) => {
    const { admission: plannedAdmission, appId, app, agent, workerRole, requestedRole, requestedName, choice, reportingHeadId } = await resolveCastTarget(
      ctx,
      args,
    );

    // Plan the complete authority bracket before any graph/name/Worker resource.
    const agentOwner = await ctx.db.agent.findUniqueOrThrow({ where: { id: agent.id }, select: { organizationId: true, ownerUserId: true } });
    const anchors: AuthorityAnchor[] = [
      { kind: 'app', id: appId }, { kind: 'agent', id: agent.id },
      ...[app.organizationId, agentOwner.organizationId].filter((id): id is string => !!id).map(id => ({ kind: 'org' as const, id })),
      ...[app.ownerUserId, agentOwner.ownerUserId].filter((id): id is string => !!id).map(id => ({ kind: 'user' as const, id })),
    ];

    // 3+4. Allocate + create.
    /** Sentinel: this name is taken, so a register walk should advance. */
    const NAME_TAKEN = Symbol('name-taken');

    /**
     * One name's cast attempt. Mints the #991 URN atom from the name being
     * allocated: `nextFreeWorkerSlug` is advisory — `workers_app_slug_uniq`
     * arbitrates — so a lost race retries against a freshly-read taken set.
     *
     * The retry budget is deliberately generous, because a SMALL cap would make
     * cor:agt:020:02's "a derived identifier never refuses" observably false
     * (PR #993 review): with N concurrent casts whose distinct names derive to
     * one base, each round lets only one winner claim a candidate, so a cap of
     * k turns the (k+1)-th caller away with a raw constraint error even though
     * its NAME is free. Every round is guaranteed progress — a loser re-reads a
     * taken set that has strictly grown — so the loop terminates on its own;
     * the cap is only a backstop against a pathological storm, set far above
     * any real concurrency on a single App's staffing.
     *
     * Exhausting it is an infrastructure failure, not an allocation refusal:
     * it surfaces as its own typed code, never as WORKER_NAME_TAKEN, so a
     * client's register-advance loop cannot mistake it for "pick another name"
     * and burn through a register that was never the problem.
     */
    const createWithSlug = async (
      candidate: string,
    ): Promise<{ id: string; name: string; slug: string } | typeof NAME_TAKEN> => {
      for (let attempt = 0; attempt < SLUG_RACE_RETRY_LIMIT; attempt++) {
        try {
          const plannedWorkerId = generateId();
          let stopFenced = false; // #5325: set in afterLock when this cast took the stop fence (see there)
          return await withAuthorizedTx(ctx, anchors, async () => {}, async (tx, txCtx) => {
            // Exclusive anchors prevent concurrent casts from upgrading SHARE App rows together.
            await lockWorkerNames(tx, appId);
            await lockAppReportsTo(tx, appId);
            await lockAppTickers(tx, appId);
            // Preserve the existing typed cast retry before the generic mechanism refusal.
            const plannedFreshApp = await tx.app.findUniqueOrThrow({ where: { id: appId } });
            if (plannedFreshApp.organizationId !== app.organizationId || plannedFreshApp.ownerUserId !== app.ownerUserId) throw castTargetChanged();
            let admission = await admitWorkerStaffAct(txCtx, app, args.instruction, plannedAdmission);
            const actWorkerIds = [plannedWorkerId, ...(reportingHeadId ? [reportingHeadId] : []),
              ...(admission.kind === 'person' ? [] : [admission.workerId])];
            await lockWorkersForAssignment(tx, actWorkerIds);
            // Cleanup doors such as public leaveApp intentionally take no authority anchor.
            // Hold the deciding membership rows as well, before any Worker row/write.
            if (ctx.userId) {
              if (app.organizationId) await tx.$queryRaw`
                SELECT user_id FROM org_members WHERE organization_id = ${app.organizationId} AND user_id = ${ctx.userId} FOR SHARE`;
              await tx.$queryRaw`
                SELECT user_id FROM app_members WHERE app_id = ${appId} AND user_id = ${ctx.userId} FOR SHARE`;
            }
            // The early read preserves refusal ordering; the deciding row is fresh after membership waits.
            const freshApp = await tx.app.findUniqueOrThrow({ where: { id: appId } });
            await requireWorkerReadAccess(txCtx, freshApp);
            if (freshApp.organizationId !== app.organizationId || freshApp.ownerUserId !== app.ownerUserId) throw castTargetChanged();
            await requireWorkerStaffAccess(txCtx, freshApp);
            const freshAgent = await tx.agent.findUniqueOrThrow({ where: { id: agent.id } });
            if (freshAgent.organizationId !== agentOwner.organizationId || freshAgent.ownerUserId !== agentOwner.ownerUserId) throw castTargetChanged();
            if (freshApp.uninstalledAt) {
              throw new GraphQLError('Cannot cast a worker in an uninstalled App.', { extensions: { code: 'APP_UNINSTALLED', appId } });
            }
            if (!(await lockAppInstallation(tx, appId, agent.id))) throw workerAgentNotInstalled(appId);
            const freshTarget = await resolveCastTarget(txCtx, args, agent.id);
            if (freshTarget.agent.id !== agent.id) throw castTargetChanged();
            if (freshTarget.reportingHeadId !== reportingHeadId) throw castTargetChanged();
            // #2458's deciding licence/role check, on the transaction. It only PLANS the missing same-org grants
            // (#2906); they are written below, once nothing that returns a value can still end the cast.
            const { provisionGrantsFor } = await assertCastable(tx, freshApp, agent.id);
            // #3256: resolveCastTarget just rechecked the role on this locked Agent, never the preflight role.
            const castRole = freshTarget.workerRole;
            if (requestedRole !== null && requestedRole.toLowerCase() !== castRole.toLowerCase()) {
              throw roleOverrideRefused(appId, castRole, requestedRole);
            }
            // Preserve PostgreSQL lower(name)'s existing typed refusal before
            // applying the additional DAP naming-equivalence check.
            if ((await takenWorkersByName(tx, appId, [candidate])).has(candidate)) return NAME_TAKEN;
            await assertWorkerNameNotConfusable(tx, appId, candidate);
            const slug = await nextFreeWorkerSlug(tx, appId, candidate);
            // #2906 / cor:agt:040:08: provision the missing same-org grants in THIS transaction. Placed after the
            // NAME_TAKEN return, which commits, so a refused name leaves none; any later throw rolls them back.
            await provisionCastGrants(tx, freshApp, agent.id, provisionGrantsFor, ctx.userId ?? null);
            await lockInstructedActRows(tx, actWorkerIds, ctx.sessionId);
            admission = await admitWorkerStaffAct(txCtx, app, args.instruction, admission, true);
            const workerIds = [plannedWorkerId, ...(freshTarget.reportingHeadId ? [freshTarget.reportingHeadId] : [])].sort();
            await tx.$queryRaw`SELECT id FROM workers WHERE id = ANY(${workerIds}::text[]) ORDER BY id FOR UPDATE`;
            const castWorkerRow = await tx.worker.create({
              data: { ...WORKER_SIGNATURE_DEFAULTS,
                id: plannedWorkerId,
                appId,
                agentId: agent.id,
                name: candidate,
                slug,
                role: castRole,
                createdBy: ctx.userId ?? null,
                // #1050 — casting does NOT hold. A name is held by the person
                // who WORKS as it, and the canonical setup flow is a coordinator
                // casting a roster that other people then bind: making the
                // caster the holder would block every one of them on a release
                // they should never have needed. So a cast worker is born UNHELD
                // and the first bind claims it.
              },
              select: { id: true, name: true, slug: true },
            });
            // #2766: the cast is recorded in its own transaction; a later refusal rolls it back with the worker.
            await appendWorkerCastEvent(tx, {
              appId, actor: staffingActActor(admission), instruction: staffingInstruction(admission), workerId: castWorkerRow.id, agentId: agent.id, role: castRole,
              reportsToWorkerId: choice.kind === 'REPORTS_TO' ? freshTarget.reportingHeadId : null,
            });
            if (choice.kind !== 'UNSET') {
              await writeReportsTo(tx, { workerId: castWorkerRow.id, appId, to: freshTarget.reportingHeadId, actor: staffingActActor(admission), setBy: 'cast' });
            }
            // #5325: a worker born into an App under a live APP stop signal is covered from its birth, with or without a reporting
            // line, so a cast that took the fence reconciles (a reporting-line birth, or an App with an unended APP signal).
            if (freshTarget.reportingHeadId || stopFenced) await reconcileStopCoverage(tx, appId, new Date());
            // #2024 (S8): the Agent's declared tickers become this worker's, with the worker subscribed, in this
            // same transaction. Any refusal rolls the whole cast back, the name allocation included.
            try {
              await instantiateAgentTickerTemplates(tx, {
                appId, agentId: agent.id, worker: castWorkerRow, createdBy: ctx.userId ?? null,
              });
            } catch (e) {
              throw generatedTickerRefusal(e) ?? e;
            }
            return castWorkerRow;
          }, { lockMode: 'exclusive', timeout: 30_000, afterLock: async tx => {
            await lockAgentTemplates(tx, agent.id, 'shared');
            // A reporting-line birth changes S6 topology: acquire the fence before name/graph/Worker resources. A no-head cast
            // is unrelated to the stop fence (castReporting2028), EXCEPT while the App has an unended APP signal (#5325): that
            // signal covers a worker born now, so the cast is ordered with it and tells the worker. With none, nothing changes;
            // a worker born in the instant one is set is covered at once by enforcement (computed live) and told at its first
            // bind, which reconciles coverage.
            // Assigned on every run of this callback (not only set to true), so a re-run of the transaction cannot keep a stale `true`.
            stopFenced = choice.kind === 'REPORTS_TO' || (await appStopSignalLive(tx, appId));
            if (stopFenced) await lockStopFence(tx, appId, 'exclusive');
          } });
        } catch (e) {
          // Order matters: a slug race is private and retried; a name
          // collision is the caller-visible allocation signal.
          if (isSlugTaken(e)) continue;
          if (isNameTaken(e)) return NAME_TAKEN;
          throw e;
        }
      }
      throw new GraphQLError(
        `Could not mint a URN slug for worker name ${JSON.stringify(candidate)} after ${SLUG_RACE_RETRY_LIMIT} attempts — too many casts are racing on the same derived slug. The name itself is not taken; retry.`,
        { extensions: { code: 'WORKER_SLUG_RACE_EXHAUSTED', name: candidate, appId } },
      );
    };

    // The uniqueness constraint IS the allocation primitive (cor:agt:020:02) —
    // a P2002 on workers_app_name_uniq maps to WORKER_NAME_TAKEN; register mode
    // advances past it.
    const allocate = async (
      candidates: string[],
    ): Promise<{ id: string; name: string; slug: string } | null> => {
      for (const candidate of candidates) {
        const row = await createWithSlug(candidate);
        if (row !== NAME_TAKEN) return row;
        if (requestedName) throw nameTaken(candidate, appId);
      }
      return null;
    };

    let created: { id: string; name: string; slug: string } | null;
    if (requestedName) {
      // Explicit name: one attempt; the DB unique arbitrates atomically, so
      // no register lock is needed (nothing register-borne is consumed).
      created = await allocate([requestedName]);
      if (!created) {
        // Unreachable in practice (allocate throws WORKER_NAME_TAKEN for an
        // explicit name) — kept for the type narrowing.
        throw nameTaken(requestedName, appId);
      }
    } else {
      // #1050: there is no register to allocate from, so a nameless cast has
      // no name source and refuses rather than inventing one. A worker's name
      // is its identity and permanent per App (cor:agt:020:02) — a
      // server-derived name would be a permanent identifier nobody chose.
      //
      // This is the path the register used to serve, and dropping it costs
      // nothing measurable: across both orgs every cast was effectively an
      // explicit name already (the ordered pool allocated nothing a --name
      // would not have, #1050 evidence).
      throw new GraphQLError(
        'Pass a name for the worker — a name is permanent within the App (cor:agt:020:02), so it is chosen, never derived.',
        { extensions: { code: 'WORKER_NAME_REQUIRED', ...(workerRole ? { role: workerRole } : {}) } },
      );
    }

    // 5. Working memory — best-effort; a failure leaves memoryId null.
    await provisionWorkerMemory(ctx, app, created);

    return ctx.db.worker.findUniqueOrThrow({ where: { id: created.id } });
  },

  /**
   * retireWorker — end the casting while reserving its name FOREVER
   * (cor:agt:020:02): a retired worker stops authoring (team chat's
   * worker-App pin checks retirement at post time) and refuses new session
   * bindings; the row — and its name reservation — survive. Idempotent: the
   * claim is guarded on `retiredAt: null`, so retiring twice (or racing
   * another retirer) returns the already-retired row unchanged.
   */
  retireWorker: async (
    _: unknown,
    { workerRef, instruction }: { workerRef: string; instruction?: ActInstruction | null },
    ctx: Context,
  ) => {
    const { worker, app } = await resolveReadableWorkerRef(ctx, workerRef);
    const initial = await admitWorkerStaffAct(ctx, app, instruction);
    let admission = initial;
    // #1416 (R204): `retired_by` is a User.id that a merge rewrites to the survivor, so the retirer takes its own
    // shared user anchor (withAuthorizedTx adds the caller's) and is re-authorized on the transaction context: a
    // retirer merged away before this point is refused instead of stamping a deleted account. Lock order, as
    // setWorkerReportsTo: authority anchors, authority-row SHARE locks, then (afterLock) the stop fence
    // exclusively, the reportsTo graph, and the worker writes.
    const anchors: AuthorityAnchor[] = [
      { kind: 'app', id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ];
    await withAuthorizedTx(
      ctx,
      anchors,
      async (txCtx) => { admission = await admitWorkerStaffAct(txCtx, app, instruction, initial); },
      async (tx, txCtx) => {
        await lockStaffingAct(tx, app, admission, ctx.sessionId, [worker.id]);
        admission = await admitWorkerStaffAct(txCtx, app, instruction, admission, true);
        const retiredAt = new Date();
        const retired = await tx.worker.updateMany({
          where: { id: worker.id, retiredAt: null },
          data: { retiredAt, retiredBy: ctx.userId ?? null },
        });
        // #1726: a retired worker reports to nobody. Workers that report TO it
        // keep their value; the roster flags them (`reportsToRetired`) rather
        // than the platform silently clearing a structure someone set.
        if (retired.count > 0) {
          // #3690 / ruling 0259 ("Retire ends grants too"): the grants this worker HOLDS end with it, in this transaction, after the
          // worker row lock (lockStaffingAct, step 5): the grant row lock is the last one taken. Only when THIS call retired it.
          await endHeldGrants(tx, 'worker', worker.id, 'WORKER_RETIRED');
          await appendWorkerRetiredEvent(tx, { appId: worker.appId, actor: staffingActActor(admission), instruction: staffingInstruction(admission), workerId: worker.id });
          await writeReportsTo(tx, { workerId: worker.id, appId: worker.appId, to: null, actor: staffingActActor(admission), setBy: 'retirement' });
          // #1747 / cor:agt:080:02: a retired worker's ticker subscriptions end
          // with it, reason WORKER_RETIRED (history kept, never deleted).
          const actor = currentActor();
          await tx.tickerSubscription.updateMany({
            where: { workerId: worker.id, endedAt: null },
            data: {
              endedAt: new Date(), endedReason: 'WORKER_RETIRED',
              endedBy: ctx.userId ?? null, endedByWorkerId: actor.workerId, endedByAgentId: actor.agentId,
            },
          });
          // #5899: its own opt-outs end with it, history kept.
          await tx.workerTickerExclusion.updateMany({
            where: { workerId: worker.id, endedAt: null },
            data: {
              endedAt: new Date(), endedReason: 'WORKER_RETIRED',
              endedBy: ctx.userId ?? null, endedByWorkerId: actor.workerId, endedByAgentId: actor.agentId,
            },
          });
          // #2024 (S8): the tickers generated for this worker end with it (and the subscriptions others hold to
          // them). Nothing else is touched.
          await endGeneratedTickersForWorker(tx, { workerId: worker.id, deletedBy: ctx.userId ?? null, at: retiredAt });
          await reconcileStopCoverage(tx, worker.appId, new Date());
        } else {
          await appendStaffingInstructionClaim(tx, { appId: app.id, admission, operation: 'worker.retire', workerId: worker.id });
        }
      },
      {
        afterLock: async (tx) => {
          // #2022: the stop fence, exclusive, before the graph lock (src/lib/stopSignals/state.ts): a retired worker
          // leaves every stop signal's coverage, recorded below.
          await lockStopFence(tx, worker.appId, 'exclusive');
          // #1726: the reportsTo graph lock BEFORE the worker row (the lock protocol in src/lib/workerReportsTo.ts).
          await lockAppReportsTo(tx, worker.appId);
          // #2024 (S8): the App ticker lock after the graph and BEFORE any worker row, the order the cast and every
          // ticker write use (a ticker edit holds it while it reads its subscribers' workers).
          await lockAppTickers(tx, worker.appId);
        },
      },
    );
    return ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id } });
  },

  /**
   * setWorkerReportsTo — #1726: set, hand over or clear who a worker reports
   * to (`reportsTo: null` clears). Well-formedness is the writer's
   * (src/lib/workerReportsTo.ts: same App, not itself, not retired, no cycle);
   * authority is decided here, on the value as it stands under the writer's
   * lock:
   *
   * - whoever manages the App (#7790: its user-owner, owner-role members, org
   *   ADMIN/OWNER, platform admins) may make any change;
   * - the worker it reports to now may hand it over or clear it: doing so is
   *   that worker's agreement;
   * - a worker that reports to nobody may be claimed by a worker for itself
   *   only when one person holds both, or placed under any worker by its own
   *   holder (INTERIM, Ada #7981, pending Holger's ruling on Rook's
   *   claim-scope question; #7931 had allowed any worker to claim).
   *
   * "A worker" is the caller's bound session's worker, in the same App, with a
   * person behind the request (the #1713 interim: a bare App key may bind any
   * session of its App, so its worker id alone proves nothing). Refused with
   * WORKER_REPORTS_TO_FORBIDDEN otherwise.
   */
  setWorkerReportsTo: async (
    _: unknown,
    { workerRef, reportsTo }: { workerRef: string; reportsTo?: string | null },
    ctx: Context,
  ) => {
    // Identity-scoped: a support session never changes the team's structure
    // (#1737 review, Diego P2-1; the read-only plugin refuses it too).
    if (ctx.impersonation) {
      throw new GraphQLError('Impersonation sessions are read-only.', { extensions: { code: 'FORBIDDEN' } });
    }
    const { worker, app } = await resolveReadableWorkerRef(ctx, workerRef);
    const to = reportsTo ? await resolveReportsToTarget(ctx, worker.appId, reportsTo) : null;
    const forbidden = () => new GraphQLError(
      'Only the worker this one reports to, a worker claiming an unclaimed one for itself, or whoever manages the App may change who it reports to.',
      { extensions: { code: 'WORKER_REPORTS_TO_FORBIDDEN', workerId: worker.id } },
    );
    // #1737 review (Rook P2-1, Diego P2-1): the authority is decided under the
    // App's anchors, on the transaction context (platform roles re-read from
    // the user row, a deleted or uninstalled App refused), with the caller's
    // App membership held FOR SHARE, so a demotion, an org-role change or an
    // uninstall either committed first and is seen, or waits for this write.
    // Lock order per src/lib/workerReportsTo.ts: anchors, the graph, then rows.
    const anchors: AuthorityAnchor[] = [
      { kind: 'app', id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ];
    try {
      await withAuthorizedTx(
        ctx,
        anchors,
        async () => {},
        async (tx, txCtx) => {
          const fresh = await tx.app.findUniqueOrThrow({ where: { id: app.id } });
          await writeReportsTo(tx, {
            workerId: worker.id, appId: worker.appId, to, actor: eventActor(ctx.userId), setBy: 'app-manager',
            authorize: async (from) => {
              // The worker arms: the request's bound worker, re-resolved here
              // (a person behind it, not retired, still able to drive this App).
              const actor = await resolveTaskActor(txCtx, fresh as unknown as TaskApp);
              const acting = actor?.kind === 'worker' ? actor.workerId : null;
              if (acting && from !== null && acting === from) return 'current';
              if (from === null && to !== null) {
                // A claim on a worker that reports to nobody. INTERIM rule (Ada
                // #7981, narrowing #7931 until Holger rules on Rook's claim-scope
                // question): a worker claims it only when ONE person holds both;
                // otherwise the claim is the target's holder's to make (or a
                // manager's). The writer holds both rows FOR UPDATE by now, so
                // neither hold can change under this decision.
                const holds = await tx.worker.findMany({
                  where: { id: { in: [worker.id, ...(acting ? [acting] : [])] } },
                  select: { id: true, heldByUserId: true },
                });
                const holderOf = (id: string) => holds.find((h) => h.id === id)?.heldByUserId ?? null;
                const targetHolder = holderOf(worker.id);
                if (acting && to === acting && targetHolder !== null && targetHolder === holderOf(acting)) return 'claimant';
                if (ctx.userId && targetHolder === ctx.userId) return 'holder';
              }
              if (await managesApp(txCtx, fresh)) return 'app-manager';
              throw forbidden();
            },
          });
          // #2022 (R95): a stop signal's team coverage follows the reporting lines, from this moment.
          await reconcileStopCoverage(tx, worker.appId, new Date());
        },
        {
          afterLock: async (tx) => {
            await lockStopFence(tx, app.id, 'exclusive');
            await lockAppReportsTo(tx, app.id);
            if (ctx.userId) {
              await tx.$queryRaw`SELECT 1 FROM app_members WHERE app_id = ${app.id} AND user_id = ${ctx.userId} FOR SHARE`;
            }
          },
        },
      );
    } catch (e) {
      if (!(e instanceof Error && e.message === 'Forbidden')) throw e;
      const now = await ctx.db.app.findUnique({ where: { id: app.id }, select: { deletedAt: true, uninstalledAt: true } });
      if (now && !now.deletedAt && now.uninstalledAt) {
        throw new GraphQLError('This App is uninstalled; its team structure is read-only.', { extensions: { code: 'APP_UNINSTALLED' } });
      }
      throw forbidden();
    }
    return ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id } });
  },

  /**
   * releaseWorker — #1050: give up a held name, or take one back.
   *
   * Holding is what makes a name a person's rather than a session's, so the
   * release is the ONLY thing that frees one. Two principals may call it, and
   * they are different acts:
   *
   * - **The holder**, releasing their own name. No notice owed; they are the
   *   only party losing anything.
   * - **An App/org admin**, force-releasing somebody else's. This exists for
   *   the case the holding model otherwise strands — a person leaves and their
   *   names are held forever — and it is the ONE path by which a name changes
   *   hands without its holder acting.
   *
   * That second path posts to the team chat, naming who released what and from
   * whom. hadron-cli#492 is precisely the case where notice was owed and there
   * was no way to give it: the displaced driver learned nothing, and could not
   * have. A silent admin override would rebuild that. The notification is
   * best-effort — a chat that cannot be posted to must not prevent an admin
   * from recovering a departed colleague's names.
   *
   * Releasing does NOT retire the worker, free the name for a different
   * casting, or touch its history: the name stays permanently allocated to
   * this casting (cor:agt:020:02), and the handoff sequence and worklog travel
   * with the worker to whoever holds it next (Holger, 2026-08-19). Release is
   * about WHO holds it, never about what it is.
   */
  releaseWorker: async (
    _: unknown,
    {
      workerRef,
      expectedHolderUserId,
      expectUnheld,
    }: { workerRef: string; expectedHolderUserId?: string | null; expectUnheld?: boolean | null },
    ctx: Context,
  ) => {
    // #1073 — the caller may state the hold it believes it is releasing.
    //
    // TWO arguments rather than one nullable id, deliberately. Distinguishing
    // "expect nobody" from "no expectation" through a nullable argument would
    // rest on KEY PRESENCE, and any layer forwarding the argument
    // unconditionally sends `undefined` — which is present, and would be read
    // as an assertion the caller never made
    // (findings:optional-arg-meets-presence-semantics, a real incident here).
    // A safety precondition must not depend on every hop between caller and
    // resolver preserving absence, so both forms are explicit values.
    const assertsHolder = typeof expectedHolderUserId === 'string' && expectedHolderUserId !== '';
    const assertsUnheld = expectUnheld === true;
    if (assertsHolder && assertsUnheld) {
      throw new GraphQLError(
        'Pass expectedHolderUserId or expectUnheld, not both — they assert contradictory holds.',
        { extensions: { code: 'BAD_USER_INPUT' } },
      );
    }
    // The READ gate runs FIRST, before the idempotent return below (PR #1052
    // review, Codex + Copilot P1). Without it this mutation was a read surface:
    // an unheld worker returned its row before any check, so anyone holding an
    // id or URN could confirm a foreign worker exists and collect its scalars —
    // through a mutation, while `Query.worker` would have refused them. A
    // shortcut placed above an authorization check is an authorization hole
    // whatever the shortcut is for. #1742: and a denial answers like an absent
    // worker, so the gate is not itself an existence oracle.
    const { worker, app } = await resolveReadableWorkerRef(ctx, workerRef);

    if (!worker.heldByUserId) {
      // An expectation of a SPECIFIC holder is violated by there being none —
      // the hold the caller meant to release is already gone, and reporting
      // success would describe an act that did not happen.
      if (assertsHolder) throw holdStale(worker.id, null);
      // Idempotent rather than an error: "nobody holds this" is the state the
      // caller asked for, and a release racing another release is not a fault.
      //
      // #1073: nothing was released, so the payload says so rather than
      // implying an act. `releasedFrom` null is what makes `forced: false`
      // unambiguous here — it is not claiming the holder was you, it is
      // reporting that there was no holder.
      return {
        worker: await ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id } }),
        releasedFromUserId: null,
        forced: false,
        notified: null,
      };
    }
    // Held, but the caller asserted it was not. This is the dangerous case
    // #1073 names: a client whose pre-read said "unheld" does not prompt, so
    // without this the hold taken in the interval is force-released SILENTLY
    // and the team chat records a public act nobody was asked about. Refused
    // before the authorization branch below, because being told the assertion
    // is stale discloses nothing the read gate above has not already allowed.
    if (assertsUnheld) throw holdStale(worker.id, worker.heldByUserId);
    // An assertion naming a DIFFERENT user than the hold we just read is stale
    // by definition — and rejecting it here is load-bearing, not tidiness
    // (PR #1084 review, Codex P1).
    //
    // Everything below decides authorization from `worker.heldByUserId`: the
    // `isHolder` branch, the admin gate it skips, and the team-chat notice that
    // only a non-holder release posts. If the guarded write could target a
    // DIFFERENT user than that decision was made against, the two come apart —
    // holder A asserting B, with the hold moving A→B in between, would release
    // B under A's holder authorization, skipping both the admin gate and the
    // notice. That is precisely the silent force-release this feature exists to
    // prevent, reintroduced by the mechanism meant to prevent it.
    //
    // So the invariant is: the authorization decision and the guarded value
    // name the SAME user, always.
    if (assertsHolder && expectedHolderUserId !== worker.heldByUserId) {
      throw holdStale(worker.id, worker.heldByUserId);
    }

    const isHolder = !!ctx.userId && worker.heldByUserId === ctx.userId;
    if (!isHolder) {
      // ADMIN, deliberately narrower than the staff gate that governs casting
      // and retirement. `requireWorkerStaffAccess` admits any non-reader
      // AppMember — right for "may staff this App", far too wide for "may take
      // a name off a colleague", which is the one path by which a name changes
      // hands without its holder acting. My own test caught this being the
      // looser gate; the decision was App/org ADMIN.
      if (ctx.impersonation) throw forbidden();
      if (!ctx.userId) throw forbidden();
      if (app.ownerUserId !== null) {
        // spec 047 strict ownership, branching on the ownership CLASS before
        // comparing owner columns (findings:org-xor-owner-null-comparison-bypass).
        if (ctx.userId !== app.ownerUserId) throw forbidden();
      } else if (app.organizationId !== null) {
        try {
          await requireOrgRole(ctx, app.organizationId, 'ADMIN');
        } catch (e) {
          // Narrow: requireOrgRole signals denial with a 'Forbidden' message (a
          // FORBIDDEN GraphQLError since #1493); a DB
          // failure inside the membership lookup must propagate rather than
          // read as "not an admin" (review:narrow-catch-blocks).
          if (!(e instanceof Error && e.message === 'Forbidden')) throw e;
          throw forbidden();
        }
      } else {
        throw forbidden();
      }
    }

    // The guard IS the check (#1073). The assertion has already been proven
    // equal to the hold we read and authorized against, so guarding on that
    // value is atomic against a change landing between the read and this write
    // — which is exactly what a client cannot achieve from outside, however
    // tightly it re-reads. Zero rows under an assertion therefore means the
    // hold moved in that window.
    const released = await ctx.db.worker.updateMany({
      where: { id: worker.id, heldByUserId: worker.heldByUserId },
      data: { heldByUserId: null, heldAt: null, updatedBy: ctx.userId ?? null },
    });
    if (released.count === 0 && assertsHolder) {
      // Zero rows under an assertion means the hold moved between the read
      // above and this write. Re-read to name who holds it NOW rather than
      // echoing the stale value the caller sent (zero-row-guarded-write-has-
      // two-causes: say which predicate failed).
      const current = await ctx.db.worker.findUnique({
        where: { id: worker.id },
        select: { heldByUserId: true },
      });
      throw holdStale(worker.id, current?.heldByUserId ?? null);
    }

    // Read the worker back HERE, not after the notice (PR #1124 review, Codex
    // P2). The team-chat post below is a network call, and re-reading after it
    // widened the window in which another caller could bind to the length of
    // that call — so the payload could carry a NEW holder while documenting a
    // null one. The notice does not touch the worker row, so reading before it
    // changes nothing except how much can happen in between. The window is
    // narrowed, not closed: `worker` is current state and `releasedFrom` is
    // what attests the release, and the SDL now says so rather than promising
    // a null hold it cannot guarantee.
    const releasedWorker = await ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id } });

    // #1073 — THREE states, and the middle one is why it is not a boolean:
    // null = no notice was owed, false = one was owed and FAILED. A client
    // cannot honestly render "we may have silently failed to announce this",
    // so collapsing them would make saying nothing the only truthful UI.
    let notified: boolean | null = null;
    if (released.count > 0 && !isHolder) {
      // Best-effort: an unreachable chat must not block an admin recovering a
      // departed colleague's names. Narrow enough to be honest — this is the
      // notification, not the operation.
      try {
        const [holder, actor] = await Promise.all([
          ctx.db.user.findUnique({
            where: { id: worker.heldByUserId },
            select: { handle: true, githubUsername: true },
          }),
          ctx.userId
            ? ctx.db.user.findUnique({
                where: { id: ctx.userId },
                select: { handle: true, githubUsername: true },
              })
            : Promise.resolve(null),
        ]);
        const nameOf = (u: { handle: string | null; githubUsername: string | null } | null) =>
          u?.handle ?? u?.githubUsername ?? 'an administrator';
        /**
         * Neutralize a user-supplied name before it goes into the notice
         * (PR #1052 review, Copilot — suppressed comment, and the best finding
         * of that round).
         *
         * Worker names are only `.trim()`ed at casting, and handles are
         * user-chosen, so a name carrying `*`, backticks or a NEWLINE can break
         * the formatting or forge extra sentences into a message whose whole
         * purpose is to be trustworthy: this is the notice that tells a team
         * their colleague's name was taken by an admin. A forged one is worse
         * than none.
         *
         * Newlines collapse first — they are what lets a name append a whole
         * fabricated line — then the emphasis and code characters are escaped.
         */
        const plainly = (value: string): string =>
          value.replace(/\s+/g, ' ').replace(/([\\`*_~[\]()#>|])/g, '\\$1').trim();
        // LAZY import: resolvers.teamChat already imports locateTeamAgent
        // from this module, so a static import here would close a cycle. It is
        // reached only on the admin force-release path, so the cost is nil and
        // the module graph stays acyclic.
        const { teamChatMutations } = await import('./resolvers.teamChat.js');
        await teamChatMutations.createTeamChatMessage(
          {},
          {
            appRef: app.id,
            body:
              `The name **${plainly(worker.name)}** was released by ${plainly(nameOf(actor))}, ` +
              `and was held by ${plainly(nameOf(holder))}. ` +
              'It is now unheld — the next person to bind it holds it. ' +
              'Nothing about the worker itself changed: its history, worklog and handoffs stay with the name.',
            replyToSeq: null,
            sessionRef: null,
          },
          ctx,
        );
        notified = true;
      } catch (e) {
        // The release STOOD; only the announcement failed. Reporting that is
        // the whole point of the tri-state — before #1073 this warning was the
        // only trace, and no caller could see it.
        notified = false;
        console.warn(
          `[releaseWorker] force-release of ${worker.id} succeeded but the team-chat notice failed:`,
          e,
        );
      }
    }

    return {
      worker: releasedWorker,
      // The holder the WRITE ended — `worker.heldByUserId` is the value the
      // authorization decision was made against AND the value the updateMany
      // guarded on, which #1084 made the same user by construction. Reporting
      // a pre-read holder here would reintroduce exactly the gap that closed.
      releasedFromUserId: released.count > 0 ? worker.heldByUserId : null,
      // Known, never guessed: reaching here as a non-holder means the admin
      // gate passed, which requires ctx.userId. So `false` always means the
      // holder was the caller — or that nothing was released.
      forced: released.count > 0 ? !isHolder : false,
      notified,
    };
  },

  /**
   * updateWorker — #1010: amend a casting's signature and trailer after the fact (cor:agt:040:04).
   *
   * #2712 removed the per-worker prompt override this mutation was first written for (#1010): per-worker
   * customisation is now the worker's own compiled boot prompt (`boot:workers:<id>:source`, cor:agt:040:06), so a
   * change to what a worker is told goes through that source, a compile and an approval, never this mutation.
   *
   * `name` is permanent by law (cor:agt:020:02 — the allocation contract). The
   * agent, and with it the role, is changed by `changeWorkerAgent` (#2458,
   * cor:dmo:050:11), never here: that change has its own checks and effects.
   *
   * Argument semantics: OMITTED preserves (the partial-update convention every other surface follows). A call that
   * names neither field changes nothing and returns the worker, behind castWorker's staffing gate.
   */
  updateWorker: async (
    _: unknown,
    args: { workerRef: string; signature?: string | null; trailer?: string | null; instruction?: ActInstruction | null },
    ctx: Context,
  ) => {
    const { worker, app } = await resolveReadableWorkerRef(ctx, args.workerRef);
    const changesSignature = 'signature' in args || 'trailer' in args;
    if (changesSignature) {
      const data: { signature?: string; trailer?: string } = {};
      const anchors: AuthorityAnchor[] = [
        { kind: 'app', id: app.id },
        ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
        ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
      ];
      let admission: ActAdmission;
      return withAuthorizedTx(ctx, anchors, async txCtx => {
        admission = await admitAppManagement(txCtx, app, forbidden, args.instruction);
        for (const field of ['signature', 'trailer'] as const) {
          if (field in args) data[field] = normalizeWorkerSignature(args[field]);
        }
      }, async (tx, txCtx) => {
        const ids = [worker.id, ...(admission.kind === 'instructed-worker' ? [admission.workerId] : [])];
        await lockWorkersForAssignment(tx, ids);
        await lockAppManagerMemberships(tx, ctx.userId, app);
        await lockInstructedActRows(tx, ids, ctx.sessionId);
        admission = await admitAppManagement(txCtx, app, forbidden, args.instruction, admission);

        const { count } = await tx.worker.updateMany({ where: { id: worker.id, retiredAt: null }, data });
        if (!count) {
          const still = await tx.worker.findUnique({ where: { id: worker.id } });
          if (!still) throw workerNotFound(args.workerRef);
          throw new GraphQLError('This worker is retired.', { extensions: { code: 'WORKER_RETIRED' } });
        }
        await appendWorkerSignatureInstructionEvent(tx, {appId:app.id,workerId:worker.id,admission,fields:Object.keys(data)});
        return tx.worker.findUniqueOrThrow({ where: { id: worker.id } });
      });
    }
    await requireWorkerStaffAccess(ctx, app);
    // A call naming neither field changes nothing, but a retired worker still refuses, as the SDL and
    // MCP descriptions say (the behavior before #2712; #2725 blind P3).
    if (worker.retiredAt) {
      throw new GraphQLError('This worker is retired.', { extensions: { code: 'WORKER_RETIRED', workerId: worker.id } });
    }
    return ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id } });
  },

  /**
   * changeWorkerAgent — #2458 / hrn:node:hadronmemory.com:specs:cor:dmo:050:11 (Holger R222): change the agent a
   * worker casts; its role follows the agent (never typed in). Name, slug, URN, signature, trailer, reporting line
   * and every past record stay; past sessions keep the agent and role they ran under (`Session.agentId`/`role`).
   *
   * #3307 / cor:dmo:050:12: an App manager acts as themselves, or their held worker carries a validated instruction.
   * Both doors use the shared gate and record the instruction in the act transaction. Host-launched sessions,
   * uninstructed workers, impersonation, App keys, runs and refused/ambiguous bindings are refused. The holder's
   * managesApp predicate still decides, never a worker grant or a claimed role.
   *
   * To what: `assertCastable`, the one casting check the cast runs too, plus the new agent must have a role of its
   * own. A refused change changes nothing.
   *
   * A COMPLETE change, in one transaction: agent and role, the per-worker boot-prompt pointer cleared (it named the
   * OLD agent's compiled prompt; the next bind takes the new agent's), the old agent's generated tickers ended and
   * the new agent's templates instantiated, the missing same-org grants provisioned, and one `worker.casting`
   * event. It takes effect at the next bind (startSession stamps agent and role from the locked worker row).
   *
   * Allowed while the worker has an open session: that session finishes under the agent and role it was bound with
   * (`Session.agentId`/`role`). Reads that serve it (its register, briefing, matcher and context-reset settings)
   * resolve from the session (src/lib/sessionPlacement.ts); every other reader sees the new row at once.
   *
   * Lock order: authority anchors, App ticker lock, caller/subject assignment locks in id order, deciding
   * memberships FOR SHARE, old/new Agent rows FOR SHARE, caller/subject Worker rows FOR UPDATE in id order, then
   * the session FOR SHARE. The final instruction/holder gate runs under these locks; the matcher and context
   * reset use assignment → Agent → Worker too.
   */
  changeWorkerAgent: async (
    _: unknown,
    args: { workerRef: string; agentRef: string; instruction?: ActInstruction | null },
    ctx: Context,
  ) => {
    const { worker, app } = await resolveReadableWorkerRef(ctx, args.workerRef);
    const anchors: AuthorityAnchor[] = [
      { kind: 'app', id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ];
    let admission: ActAdmission;
    return withAuthorizedTx(ctx, anchors, async txCtx => {
      admission = await admitAppManagement(txCtx, app, forbidden, args.instruction);
    }, async (tx, txCtx) => {
      // Only a caller who passed the gate learns whether the agent exists: absent and not installed are one answer.
      let toAgentId: string;
      try {
        ({ id: toAgentId } = await resolveAgentRef(tx as unknown as Context['db'], args.agentRef.trim()));
      } catch (e) {
        if (e instanceof AgentNotFoundError) throw workerAgentNotInstalled(app.id);
        throw e;
      }
      const actWorkerIds = [worker.id, ...(admission.kind === 'instructed-worker' ? [admission.workerId] : [])];
      await lockWorkersForAssignment(tx, actWorkerIds);
      await lockAppManagerMemberships(tx, ctx.userId, app);
      const before = await tx.worker.findUnique({ where: { id: worker.id }, select: { agentId: true } });
      if (!before) throw workerNotFound(args.workerRef);
      const agentIds = [...new Set([before.agentId, toAgentId])].sort();
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ANY(${agentIds}::text[]) ORDER BY id FOR SHARE`;
      await lockInstructedActRows(tx, actWorkerIds, ctx.sessionId);
      admission = await admitAppManagement(txCtx, app, forbidden, args.instruction, admission);
      const [locked] = await tx.$queryRaw<Array<{ agent_id: string; role: string | null; retired_at: Date | null; name: string; boot_prompt_node_id: string | null }>>`
        SELECT agent_id, role, retired_at, name, boot_prompt_node_id FROM workers WHERE id = ${worker.id} FOR UPDATE`;
      if (!locked) throw workerNotFound(args.workerRef);
      if (locked.retired_at) {
        throw new GraphQLError('This worker is retired; its casting no longer changes.', { extensions: { code: 'WORKER_RETIRED', workerId: worker.id } });
      }
      // The Agent locks above were taken for the agent read before the worker lock. A change that landed in between
      // moved it, so this transaction holds the wrong row: refuse rather than decide on an unlocked agent.
      if (locked.agent_id !== before.agentId) {
        throw new GraphQLError('This worker’s agent changed while the change was in flight; read it again.', {
          extensions: { code: 'WORKER_CASTING_STALE', workerId: worker.id },
        });
      }
      if (locked.agent_id === toAgentId) {
        throw new GraphQLError('This worker already casts that agent; nothing to change.', {
          extensions: { code: 'WORKER_AGENT_UNCHANGED', workerId: worker.id },
        });
      }
      const freshApp = await tx.app.findUniqueOrThrow({ where: { id: app.id } });
      if (!(await lockAppInstallation(tx, app.id, toAgentId))) throw workerAgentNotInstalled(app.id);
      const { agent, provisionGrantsFor } = await assertCastable(tx, freshApp, toAgentId);
      const toRole = requireWorkerAgentRole(agent, worker.id);
      // #2917: the plan above is a read made before this write, and the write is ON CONFLICT DO NOTHING, so a
      // concurrent revoked row would leave it stale; provisionCastGrants judges the licence again (as the cast does).
      await provisionCastGrants(tx, freshApp, agent.id, provisionGrantsFor, ctx.userId ?? null);
      try {
        await endGeneratedTickersForWorker(tx, { workerId: worker.id, deletedBy: ctx.userId ?? null, at: new Date() });
        await tx.worker.update({
          where: { id: worker.id },
          data: { agentId: agent.id, role: toRole, bootPromptNodeId: null, bootPromptUrn: null },
        });
        await instantiateAgentTickerTemplates(tx, {
          appId: app.id, agentId: agent.id, worker: { id: worker.id, name: locked.name }, createdBy: ctx.userId ?? null,
        });
      } catch (e) {
        throw generatedTickerRefusal(e) ?? e;
      }
      await appendWorkerCastingEvent(tx, {
        appId: app.id, actor: admission.kind === 'instructed-worker' ? {userId:admission.userId,workerId:admission.workerId,agentId:admission.agentId} : eventActor(ctx.userId), workerId: worker.id,
        fromAgentId: locked.agent_id, toAgentId: agent.id, fromRole: locked.role, toRole,
        clearedBootPromptNodeId: locked.boot_prompt_node_id,
        instruction: admission.kind === 'instructed-worker' ? admission.instruction : undefined,
      });
      return tx.worker.findUniqueOrThrow({ where: { id: worker.id } });
    }, { afterLock: async (tx) => { await lockAppTickers(tx, app.id); } });
  },

  /** #1162 / cor:dmo:050:11: only an unreferenced, released miscast is removable. */
  deleteWorker: async (
    _: unknown,
    { workerRef, confirmNoExternalAttribution, instruction }: { workerRef: string; confirmNoExternalAttribution?: boolean | null; instruction?: ActInstruction | null },
    ctx: Context,
  ) => {
    const { worker, app } = await resolveReadableWorkerRef(ctx, workerRef);
    const initial = await admitWorkerStaffAct(ctx, app, instruction);
    // Auth first: the negative attestation must not open a roster oracle.
    if (confirmNoExternalAttribution !== true) {
      throw new GraphQLError(
        'Verify that no signed commit, trailer, PR, comment, review or published artifact attributes work to this worker, then explicitly confirm. Database checks cannot prove external absence. If history is known or uncertain, retire instead.',
        { extensions: { code: 'WORKER_EXTERNAL_ATTRIBUTION_UNCONFIRMED' } },
      );
    }
    const refuse = () => new GraphQLError('This worker has persisted references, an unreleased stint, or encrypted attribution that cannot be verified. Retire it instead.', {
      extensions: { code: 'WORKER_IN_USE', workerId: worker.id },
    });
    // #4809: no census outside the transaction. The one inside the SERIALIZABLE transaction is the authoritative one
    // (the fence's guarantee rests on it); an early outside run only doubled the cost of a refusal.
    try {
      await ctx.db.$transaction(async (tx) => {
        // Preserve this door's SERIALIZABLE reference fence (including uninstalled Apps), while adding
        // a live transaction principal and the same canonical caller/subject/grant bracket as the other doors.
        await lockAuthorityAnchors(tx, [
          { kind: 'app', id: app.id }, ...(ctx.userId ? [{ kind: 'user' as const, id: ctx.userId }] : []),
          ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
          ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
        ], 'shared');
        await tx.$queryRaw`SELECT id FROM apps WHERE id = ${app.id} FOR SHARE`;
        const txCtx = await liveTxContext(ctx, tx);
        let admission = await admitWorkerStaffAct(txCtx, app, instruction, initial);
        await lockStaffingAct(tx, app, admission, ctx.sessionId, [worker.id]);
        admission = await admitWorkerStaffAct(txCtx, app, instruction, admission, true);
        // Re-read after acquiring the identity lock; stale pre-wait eligibility
        // never authorizes destruction. The private MVCC fence
        // and SERIALIZABLE census jointly reject pre-wait snapshots.
        await tx.$queryRaw`SELECT id FROM workers WHERE id = ${worker.id} FOR UPDATE`;
        await tx.$executeRaw`INSERT INTO worker_reference_fences(subject_id) VALUES (${worker.id})
          ON CONFLICT (subject_id) DO UPDATE SET version = worker_reference_fences.version + 1`;
        const current = await tx.worker.findUnique({ where: { id: worker.id } });
        if (!current) throw new GraphQLError('Worker not found.', { extensions: { code: 'WORKER_NOT_FOUND' } });
        if (await miscastHasReferences(tx, current)) throw refuse();
        await deletePristineGeneratedTickers(tx, worker.id);
        await tx.session.deleteMany({ where: { workerId: worker.id } });
        await tx.worker.delete({ where: { id: worker.id } });
        if (current.memoryId) await tx.memory.delete({ where: { id: current.memoryId } });
        // #2766: recorded last, so any refusal above leaves no event; the row is gone, the id stays in the history.
        await appendWorkerDeletedEvent(tx, { appId: current.appId, actor: staffingActActor(admission), instruction: staffingInstruction(admission), workerId: worker.id });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: workerCensusTransactionTimeoutMs() });
    } catch (error) {
      if (error instanceof WorkerCensusIncompleteError) throw censusIncomplete(worker.id);
      // The fence deliberately makes a stale SERIALIZABLE snapshot abort.
      // Raw statements report 40001/40P01 as P2010; model writes use P2034.
      if (error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2034' || (error.code === 'P2010' && ['40001', '40P01'].includes(String(error.meta?.code))))) {
        throw new GraphQLError('Worker references changed concurrently. Retry the verified-unused repair, or retire instead.', {
          extensions: { code: 'WORKER_IN_USE', workerId: worker.id },
        });
      }
      throw error;
    }
    return true;
  },
};

export const workerQueries = {
  /**
   * #3599: the delete's act admission and private census, without its destructive transaction.
   * No attestation input or durable reservation (hrn:node:hadronmemory.com:specs:cor:agt:020:03).
   * An instructed read records its claim with the target as subject, so bookkeeping never poisons the census
   * (hrn:node:hadronmemory.com:specs:cor:dmo:050:12). Never return census details.
   *
   * #3608: the preview takes no target lock, so the real delete can commit between the census and the
   * claim, and the fence then refuses the claim. The worker has gone, so the door answers as the
   * census would (cor:dmo:050:11). Caught outside the transaction, so the claim stays rolled back.
   * `workerRef` is on the fence's refusal only for a worker reference. One naming another worker (the
   * actor) or a session is a different fact and passes through.
   */
  deleteWorkerPreview: async (
    _: unknown,
    { workerRef, instruction }: { workerRef: string; instruction?: ActInstruction | null },
    ctx: Context,
  ) => {
    const { worker, app } = await resolveReadableWorkerRef(ctx, workerRef);
    const initial = await admitWorkerStaffAct(ctx, app, instruction);
    // The real delete deliberately supports retained uninstalled Apps. Reuse its exact authority
    // prologue, not withAuthorizedTx's stricter App/org liveness checks (#3599 FIT correction).
    try {
      return await ctx.db.$transaction(async (tx) => {
        await lockAuthorityAnchors(tx, [
          { kind: 'app', id: app.id }, ...(ctx.userId ? [{ kind: 'user' as const, id: ctx.userId }] : []),
          ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
          ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
        ], 'shared');
        await tx.$queryRaw`SELECT id FROM apps WHERE id = ${app.id} FOR SHARE`;
        const txCtx = await liveTxContext(ctx, tx);
        let admission = await admitWorkerStaffAct(txCtx, app, instruction, initial);
        // Caller/grant locks only: never the target worker or the delete's MVCC fence.
        await lockStaffingAct(tx, app, admission, ctx.sessionId);
        admission = await admitWorkerStaffAct(txCtx, app, instruction, admission, true, false);
        const current = await tx.worker.findUnique({ where: { id: worker.id } });
        if (!current) throw new GraphQLError('Worker not found.', { extensions: { code: 'WORKER_NOT_FOUND' } });
        if (await miscastHasReferences(tx, current)) {
          throw new GraphQLError('This worker has persisted references, an unreleased stint, or encrypted attribution that cannot be verified. Retire it instead.', {
            extensions: { code: 'WORKER_IN_USE', workerId: worker.id },
          });
        }
        await appendStaffingInstructionClaim(tx, { appId: app.id, admission, operation: 'worker.delete-preview', workerId: worker.id });
        return { workerId: worker.id, attestationRequired: true };
      }, { timeout: workerCensusTransactionTimeoutMs() });
    } catch (error) {
      if (error instanceof WorkerCensusIncompleteError) throw censusIncomplete(worker.id);
      if (error instanceof GraphQLError && error.extensions.code === 'WORKER_REFERENCE_NOT_FOUND' && error.extensions.workerRef === worker.id) {
        throw workerNotFound(workerRef);
      }
      throw error;
    }
  },
  /**
   * Read one worker (cor:api:120 find-one). The ref is a Worker id, an
   * `hrn:worker:<root>:<app-slug>:<worker-slug>` URN (#991), or — with
   * `appRef` — the worker's NAME ("Iris", #990/#1015).
   *
   * The forms are told apart by SHAPE, never by trying each in turn: an id or a
   * scheme-prefixed URN is self-describing, anything else is a name. Falling
   * back from a failed URN resolution to a name lookup would make a typo'd URN
   * silently search the roster (startSession's rule).
   *
   * This read is what makes a boot briefing RE-FETCHABLE (#1015): `Worker.prompt`
   * renders live from the role agent's template, so an agent that lost its
   * briefing to a compaction can recover it here instead of opening a second
   * session or forcing a takeover of itself — both of which corrupt the
   * provenance record the Worker model exists to produce.
   */
  worker: async (
    _: unknown,
    { ref, appRef }: { ref: string; appRef?: string | null },
    ctx: Context,
  ) => {
    const trimmed = ref?.trim() ?? '';
    // The NAME form is activated by `appRef`, not by shape alone — it is
    // strictly ADDITIVE. Without an appRef the resolver behaves exactly as it
    // did before #1015, including for a name-shaped ref: an unresolvable ref of
    // any shape refuses WORKER_NOT_FOUND, which is the standing no-oracle
    // contract. Branching on shape alone would have re-labelled that refusal
    // and told a caller which of their guesses merely lacked App context.
    //
    // A name is unique only WITHIN an App (cor:agt:020:02), so appRef is what
    // makes the lookup well-defined; guessing across the caller's Apps would
    // resolve one name to several workers. An id or URN is self-describing and
    // wins over appRef rather than being checked against it — the same shape
    // test startSession uses, so a typo'd URN never silently degrades into a
    // roster search.
    if (appRef && trimmed !== '' && !isId(trimmed) && !hasSchemePrefix(trimmed)) {
      // An unresolvable appRef collapses into WORKER_NOT_FOUND too (PR #1019
      // review, Codex P2). `resolveAppRef` throws AppNotFoundError, which would
      // escape BEFORE the gated helper's collapse and let a caller tell a
      // nonexistent App apart from a live one with no such worker — an
      // existence oracle over other tenants' App refs, reintroduced through the
      // very argument that was supposed to be gated. The collapse has to cover
      // every input to the lookup, not just the name.
      let appId: string;
      try {
        ({ id: appId } = await resolveAppRef(ctx.db, appRef));
      } catch (e) {
        // #4893/#2975: only a name-resolution outcome collapses into WORKER_NOT_FOUND; a
        // database fault propagates (it is not "worker not found").
        if (!isAppRefResolutionFailure(e)) throw e;
        throw new GraphQLError('Worker not found.', {
          extensions: { code: 'WORKER_NOT_FOUND' },
        });
      }
      // Gate-then-lookup, with denial and absence collapsed — see
      // resolveWorkerIdByNameGated for why the ordering is the contract.
      const byName = await resolveWorkerIdByNameGated(ctx, appId, trimmed);
      if (!byName) {
        throw new GraphQLError('Worker not found.', {
          extensions: { code: 'WORKER_NOT_FOUND' },
        });
      }
      return singleWorkerActivityRow(await ctx.db.worker.findUniqueOrThrow({ where: { id: byName } }));
    }
    // #1149: by id or URN the caller names one worker, so the PROFILE gate
    // admits; the field resolvers mask everything beyond the profile.
    const worker = await resolveProfileWorkerRef(ctx, ref);
    return singleWorkerActivityRow(await ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id } }));
  },

  /**
   * The App's staff list (cor:agt:020:01 — Workers are the staff; AppAgent is
   * the install roster). Retired castings are hidden by default; pass
   * includeRetired for the full historical staff.
   */
  workers: async (
    _: unknown,
    {
      appRef,
      includeRetired,
      limit,
      offset,
    }: { appRef: string; includeRetired?: boolean | null; limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => {
    const { id: appId } = await resolveAppRefConcealed(ctx.db, appRef);
    const app = await ctx.db.app.findUniqueOrThrow({ where: { id: appId } });
    await requireWorkerReadAccess(ctx, app);
    const where = {
      appId,
      ...(includeRetired ? {} : { retiredAt: null }),
    };
    const [items, total] = await Promise.all([
      ctx.db.worker.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: clampListTake(limit),
        skip: offset ?? 0,
      }),
      ctx.db.worker.count({ where }),
    ]);
    // #2971: one memo per page resolution, carried on the rows it serves (never on ctx), so `prompt` on N items reads
    // what the page shares once. Only `prompt` reads it.
    const pageMemo = newWorkerPromptPageMemo(ctx);
    return { items: items.map((row) => ({ ...row, [PAGE_MEMO]: pageMemo })), total };
  },

  /**
   * Workers CURRENTLY held by one user across every App this caller may read
   * (#1344). App authorization is embedded in BOTH the item and count queries
   * before the holder predicate can influence membership or pagination.
   * Unknown users collapse to the same empty page as no visible holds, so the
   * surface is not a cross-tenant account oracle.
   */
  heldWorkers: async (
    _: unknown,
    {
      userRef,
      includeRetired,
      limit,
      offset,
    }: { userRef: string; includeRetired?: boolean | null; limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => {
    let heldByUserId: string;
    try {
      heldByUserId = (await resolveUserRefOrEmail(ctx.db, userRef)).id;
    } catch (err) {
      if (err instanceof UserNotFoundError || err instanceof AmbiguousUserRefError) {
        return { items: [], total: 0 };
      }
      throw err;
    }
    // An email is a PERSONAL field (`canSeeUserPersonalFields`: self, a shared
    // org, or a platform admin). Resolving one for anybody else would let a
    // caller who can read an App's workers — a direct App member from another
    // org, or a pure App key — confirm a guessed email by the page coming back
    // non-empty. For them the email names nobody, like a missing user.
    if (isEmailUserRef(userRef) && !(await canSeeUserPersonalFields(ctx, heldByUserId))) {
      return { items: [], total: 0 };
    }

    const where: Prisma.WorkerWhereInput = {
      heldByUserId,
      ...(includeRetired ? {} : { retiredAt: null }),
      AND: [
        await workerReadableWhere(ctx),
        // App keys can outlive their row's soft deletion in cached credentials;
        // uninstalled is readable by contract, deleted is not.
        { app: { is: { deletedAt: null } } },
      ],
    };
    const [rows, total] = await Promise.all([
      ctx.db.worker.findMany({
        where,
        include: { app: { select: { urn: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: clampListTake(limit),
        skip: Math.max(0, offset ?? 0),
      }),
      ctx.db.worker.count({ where }),
    ]);

    const activity = await loadWorkersActivity(ctx, rows.map((row) => row.id));
    primeHeldWorkerCaches(
      ctx,
      rows.map((row) => ({ appId: row.appId, appUrn: row.app.urn })),
    );
    return {
      total,
      items: rows.map((row) => ({
        ...row,
        __heldWorkerActivity: activity.get(row.id) ?? {
          hasLiveSession: false,
          holdsOpenSession: false,
          lastActiveAt: null,
          bound: false,
          bindingFamily: null,
          bindingModel: null,
          modelReportedAt: null,
        },
      })),
    };
  },

  /**
   * castWorkerPreview — #964: the dry-run for the one IRREVERSIBLE act in the
   * team feature (a cast name is permanent, cor:agt:020:02). A QUERY, not a
   * dryRun flag: a Boolean argument cannot switch a GraphQL return type, and
   * "single implementation" is a server-code property — the resolution half
   * (`resolveCastTarget`: App gate, agent by ref or personaRole, typed
   * refusals) is the SAME code castWorker runs, and the name projection
   * consults the same roster the allocation's unique arbitrates. Returns what
   * the caller needs to decide: the name the cast would allocate, the
   * composed boot prompt (reviewable BEFORE the name is permanent), and which Team Agent
   * resolved.
   *
   * THE PREVIEW RESERVES NOTHING. No lease exists by law (cor:agt:020:03 —
   * liveness and allocation both derive from real rows, never a hold), so a
   * previewed name may be gone at cast time, by design. Authorization is the
   * MINT gate, not a looser read gate: a preview reveals a name the caller
   * could mint anyway.
   */
  castWorkerPreview: async (_: unknown, args: CastArgs, ctx: Context) => {
    const planned = await resolveCastTarget(ctx, args);
    const app = planned.app;
    const anchors: AuthorityAnchor[] = [{ kind: 'app', id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : [])];
    let admission: StaffActAdmission;
    return withAuthorizedTx(ctx, anchors, async txCtx => {
      admission = await admitWorkerStaffAct(txCtx, app, args.instruction, planned.admission);
    }, async (tx, txCtx) => {
      const ctx = txCtx;
      await lockStaffingAct(tx, app, admission, ctx.sessionId);
      admission = await admitWorkerStaffAct(txCtx, app, args.instruction, admission, true, false);

      const { appId, agent, workerRole, requestedName, choice, reportingHeadId } = await resolveCastTarget(
        ctx,
        args,
        planned.agent.id,
      );
      let name: string;
      if (requestedName) {
        // Taken-ness judged by the DB's lower() — the constraint's own
        // expression (see takenWorkersByName).
        const taken = await takenWorkersByName(ctx.db, appId, [requestedName]);
        if (taken.has(requestedName)) {
          throw nameTaken(requestedName, appId);
        }
        await assertWorkerNameNotConfusable(ctx.db, appId, requestedName);
        name = requestedName;
      } else {
        // #1050: same refusal as castWorker, and deliberately the SAME code —
        // the preview's whole contract is to answer "what would the cast do",
        // so a nameless preview must fail exactly where the cast would.
        throw new GraphQLError(
          'Pass a name for the worker — a name is permanent within the App (cor:agt:020:02), so it is chosen, never derived.',
          { extensions: { code: 'WORKER_NAME_REQUIRED', ...(workerRole ? { role: workerRole } : {}) } },
        );
      }

      const previewRole = workerRole;
      // No worker row or session exists yet, so url / model / reports-to have nothing to fill.
      const values = withWorkerSignatures({
        'worker.name': name,
        'worker.role': previewRole,
        'agent.name': agent.name,
        'worker.reportsTo.name': '',
        'worker.signature': '',
        'worker.trailer': '',
        'worker.url': '',
        'session.llmModel': '',
      }, WORKER_SIGNATURE_DEFAULTS);
      // #2047 (S10): the preview shows what a bind would be served now (no worker pointer exists yet); a prompt that could not
      // be served previews as none rather than failing a cast it does not gate. #2712: there is no other text to preview.
      let servedTemplate: string | null = null;
      try {
        servedTemplate = (await resolveServedBootPrompt(ctx.db, { surface: 'bind', appId, agent: { id: agent.id, name: agent.name } })).content;
      } catch (err) {
        const code = (err as { extensions?: { code?: unknown } }).extensions?.code;
        if (typeof code !== 'string' || !code.startsWith('BOOT_PROMPT_')) throw err;
        servedTemplate = null;
      }
      const prompt = servedTemplate ? applyPlatformVariables(servedTemplate, values) : null;

      // #2024 (S8): the tickers this cast would create, validated by the cast's own planner. Non-reserving: it reads
      // what is committed now without reserving a worker or ticker, so a cast may still differ if the App changes.
      let tickers;
      try {
        tickers = await planGeneratedTickers(ctx.db as unknown as Prisma.TransactionClient, { appId, agentId: agent.id, workerName: name });
      } catch (e) {
        throw generatedTickerRefusal(e) ?? e;
      }

      await appendStaffingInstructionClaim(tx, { appId, admission, operation: 'worker.preview', agentId: agent.id });
      return {
        name,
        role: workerRole,
        agentId: agent.id,
        agentName: agent.name,
        prompt,
        teamPlacement: choice.kind,
        reportsToWorkerId: reportingHeadId,
        // Deprecated (#2049 S12): always null; kept so older clients' queries validate.
        hasNamePlaceholder: null,
        tickers: tickers.map((t) => ({
          name: t.name,
          templateId: t.templateId,
          templateRevision: t.templateRevision,
          requestedCadenceSeconds: t.requestedCadenceSeconds,
          effectiveCadenceSeconds: t.effectiveCadenceSeconds,
          relevance: t.relevance,
          reasons: enumReasons(t.reasons),
          alarmReasons: alarmReasonsOf(t.reasons),
        })),
      };
    });
  },
};

/**
 * Per-worker driving state: is a session live, and when was it last driven.
 *
 * #1707 (cor:agt:060:04) adds the BINDING, which is not the same fact as
 * liveness: a worker is `bound` while it has an OPEN session (not ended), and
 * `bindingFamily` is the model family of the newest open session — the latest
 * bind — or null when that session reported none. Going quiet never unbinds
 * (#1114; cor:agt:020:03 separates inactivity from ending a stint), so a
 * lapsed but open session keeps its family; only an end, or a newer bind,
 * clears or replaces it (#1723 review, Diego P2-2).
 */
/** #3674: only Query.worker marks its one-row result. Lists keep the App fold (no N+1). */
const singleWorkerActivityRows = new WeakSet<object>();
function singleWorkerActivityRow<T extends object>(row: T): T {
  singleWorkerActivityRows.add(row);
  return row;
}
type WorkerActivityParent = {
  id: string; appId: string; __heldWorkerActivity?: WorkerActivity;
};

/** Same SQL/predicate as the roster and binder; only the rows whose history is folded change. */
async function workerFieldActivity(
  ctx: Context,
  worker: WorkerActivityParent,
  info?: { operation?: { operation?: string } },
): Promise<Map<string, WorkerActivity>> {
  const memoize = info?.operation?.operation === 'query';
  if (!singleWorkerActivityRows.has(worker)) return loadAppWorkerActivity(ctx, worker.appId, { memoize });
  // Query-only, request-local and separate from the App cache: an alias/list in
  // the same operation must never inherit this single-worker result. Mutations
  // and unmarked nested rows retain their existing fresh/App-wide behavior.
  type Cache = Map<string, Promise<Map<string, WorkerActivity>>>;
  const holder = ctx as Context & { singleWorkerActivityCache?: Cache };
  const cache = memoize ? (holder.singleWorkerActivityCache ??= new Map()) : null;
  const key = JSON.stringify([worker.appId, worker.id]);
  let pending = cache?.get(key);
  if (!pending) {
    pending = queryWorkerActivity(ctx, Prisma.sql`w.app_id = ${worker.appId} AND w.id = ${worker.id}`, new Date());
    cache?.set(key, pending);
  }
  return pending;
}

/** The #2252 fields' shared read: masked to null on the family gate, else the activity row of the one fold. */
async function bindingModelOf(
  ctx: Context,
  worker: WorkerActivityParent,
  info?: { operation?: { operation?: string } },
): Promise<WorkerActivity | null> {
  if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
  if (worker.__heldWorkerActivity) return worker.__heldWorkerActivity;
  const activity = await workerFieldActivity(ctx, worker, info);
  return activity.get(worker.id) ?? null;
}

export type WorkerActivity = {
  hasLiveSession: boolean;
  /** #3815: an open session not past its hard expiry, however quiet: the matcher's reach (a quiet session is not gone, #1114). */
  holdsOpenSession: boolean;
  lastActiveAt: Date | null;
  bound: boolean;
  bindingFamily: string | null;
  /** #2252: the newest open session's reported model, its report time, and the tier derived from it. */
  bindingModel: string | null;
  modelReportedAt: Date | null;
};

/**
 * Database-side activity fold shared by one-App rosters and the cross-App
 * held-workers page. `scope` must constrain `w`; sessions remain unbounded but
 * the output is one aggregate row per worker.
 *
 * This SQL is deliberately the database twin of `lib/sessionActivity.ts`:
 * the differential matrix in resolvers.worker.test.ts pins them together. A
 * live session is open AND inside its type-specific idle window; deleted
 * sessions do not count; reaper writes are not genuine activity; and activity
 * after an end is capped at the end instant.
 *
 * Side effect (#4273; documented for #4285, Arianna's BLIND P3): the read first runs `set_config('jit', 'off', true)`,
 * which is LOCAL to the transaction it runs in. On the shared client (which has `$transaction`) both statements run in ONE
 * short transaction of their own, at the client's default isolation, so the setting dies with it and never reaches the next
 * pool user. On a caller's transaction client (no `$transaction`) both run ON that transaction: no nested transaction is
 * opened, its isolation is unchanged, and JIT stays off for the rest of the CALLER's transaction.
 */
async function queryWorkerActivity(
  ctx: Context,
  scope: Prisma.Sql,
  now: Date,
): Promise<Map<string, WorkerActivity>> {
  type Row = { workerId: string; live: boolean; holdsOpen: boolean; lastActiveAt: Date | null; bound: boolean; bindingFamily: string | null; bindingModel: string | null; modelReportedAt: Date | null };
  // #4273: the per-session usage probe below is estimated per session and so crosses jit_above_cost on any App with a
  // few thousand sessions, though almost every probe is never executed; JIT then compiled for ~400 ms on a 4 ms plan, and
  // the stall tick reached this read nine times a pass. The setting is local to the transaction it is made in.
  const run = async (tx: Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>): Promise<Row[]> => {
    await setWorkerActivityPlanSettings(tx);
    return tx.$queryRaw<Row[]>(workerActivitySql(scope, now));
  };
  // A transaction client exposes no `$transaction`; the shared client does (#4285: one guard instead of two casts).
  type Runner = { $transaction: <T>(f: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T> };
  const db = ctx.db as unknown as Prisma.TransactionClient | Runner;
  const opensItsOwn = (c: typeof db): c is Runner => typeof (c as Partial<Runner>).$transaction === 'function';
  const rows = opensItsOwn(db) ? await db.$transaction((tx) => run(tx)) : await run(db);
  return new Map<string, WorkerActivity>(
    rows.map((row) => [
      row.workerId,
      {
        hasLiveSession: row.live,
        holdsOpenSession: row.holdsOpen,
        lastActiveAt: row.lastActiveAt,
        bound: row.bound,
        bindingFamily: normalizeFamily(row.bindingFamily),
        bindingModel: row.bindingModel,
        modelReportedAt: row.modelReportedAt,
      },
    ]),
  );
}

/**
 * The planner settings the activity read runs under, both local to the transaction they are made in.
 *  - `jit` off (#4273): see the note in `queryWorkerActivity`.
 *  - `enable_incremental_sort` off (#4397): the per-session probe wants ORDER BY session_id DESC, created_at DESC
 *    LIMIT 1, which the partial (session_id, created_at) index serves with ONE descent. The planner prices an
 *    Incremental Sort over usage_events_session_id_idx as cheaper, because it assumes the average session's few hundred
 *    rows per group, and then reads EVERY row of a long-open session (the incident's shape). With it off, a Sort over
 *    the whole session is never cheaper than the index's near-zero startup, so only the session-activity index
 *    can serve the probe. Exported so the plan pins run under exactly what ships.
 */
export async function setWorkerActivityPlanSettings(tx: Pick<Prisma.TransactionClient, '$executeRaw'>): Promise<void> {
  await tx.$executeRaw`SELECT set_config('jit', 'off', true), set_config('enable_incremental_sort', 'off', true)`;
}

/**
 * The SQL of `queryWorkerActivity`, exported so its PLAN can be pinned
 * (#1903): its per-session activity probe took production down when it ran
 * as a backward walk of usage_events_created_at_idx.
 */
export function workerActivitySql(scope: Prisma.Sql, now: Date): Prisma.Sql {
  // AGGREGATED IN THE DATABASE, one row per worker (PR #1086 review, Codex
  // P2). This SQL is a SECOND implementation of `lib/sessionActivity.ts`, and
  // that is deliberate: one derivation aggregates unbounded history inside
  // the query; the other works on rows already in hand for the takeover
  // prompt. The differential test in resolvers.worker.test.ts pins them to the
  // same answer.
  //
  // The first implementation fetched every session and folded in JavaScript.
  // Session history is unbounded, so latency and heap grew with the App's
  // lifetime. This query's output is O(workers), not O(sessions).
  //
  // Three rules are load-bearing:
  //  - deleted sessions do not count, matching the bind gate;
  //  - ANY recent open session makes the worker live (`force` permits several);
  //  - auto-expiry's update is not genuine driver activity.
  //
  // #1114: bind naive-UTC literals. Prisma binds JS Date as timestamptz while
  // these columns are timestamp WITHOUT time zone; a bare comparison coerces
  // the column using the session timezone and is only accidentally correct on
  // a UTC server (findings:prisma-naive-timestamp-raw-sql).
  const cut = idleCutoffs(now);
  const activityAt = Prisma.sql`GREATEST(
                   s.started_at,
                   CASE WHEN s.auto_expired_at IS NULL THEN s.updated_at END,
                   ue.max_created
                 )`;
  // LIVE IS DERIVED, not stored. An open row proves only that nobody closed
  // it, so activity must also fall inside the type's idle window
  // (cor:agt:020:11 — reader and binder share one predicate).
  const sessionLive = Prisma.sql`(
             s.ended_at IS NULL
             AND (s.expires_at IS NULL OR s.expires_at > ${toNaiveUtc(now)}::timestamp)
             AND ${activityAt} >= (CASE s.type::text
                         WHEN 'DEVELOPER'  THEN ${toNaiveUtc(cut.DEVELOPER)}::timestamp
                         WHEN 'CHATBOT'    THEN ${toNaiveUtc(cut.CHATBOT)}::timestamp
                         WHEN 'AUTOMATION' THEN ${toNaiveUtc(cut.AUTOMATION)}::timestamp
                         WHEN 'EDGE'       THEN ${toNaiveUtc(cut.EDGE)}::timestamp
                       END))`;
  return Prisma.sql`
    SELECT s.worker_id AS "workerId",
           bool_or(${sessionLive}) AS "live",
           -- #3815: open and inside any hard expiry; the idle window plays no part (silence is not abandonment, #1114).
           COALESCE(bool_or(s.ended_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ${toNaiveUtc(now)}::timestamp)), false) AS "holdsOpen",
           -- #1707: the BINDING is any open session, live or quiet; its family
           -- is the newest open session's (the latest bind), null included —
           -- a newer bind that reported none does not inherit an older one's.
           bool_or(s.ended_at IS NULL) AS "bound",
           (array_agg(s.family ORDER BY s.started_at DESC, s.id DESC)
              FILTER (WHERE s.ended_at IS NULL))[1] AS "bindingFamily",
           -- #2252: the model and its report time come from the SAME newest open
           -- session as the family (same ordering), so a newer bind that reported
           -- none does not inherit an older one's, and the two never mix sessions.
           (array_agg(s.llm_model ORDER BY s.started_at DESC, s.id DESC)
              FILTER (WHERE s.ended_at IS NULL))[1] AS "bindingModel",
           (array_agg(s.model_reported_at ORDER BY s.started_at DESC, s.id DESC)
              FILTER (WHERE s.ended_at IS NULL))[1] AS "modelReportedAt",
           max(LEAST(GREATEST(
             s.started_at,
             -- The reaper advances updated_at while setting auto_expired_at.
             -- Counting that maintenance write would make an abandoned worker
             -- look recently driven; omit it and safely under-report instead.
             CASE WHEN s.auto_expired_at IS NULL THEN s.updated_at END,
             ue.max_created
           -- Activity cannot postdate the end. updateSession and late usage
           -- attribution may write after ended_at, but neither means someone
           -- was still driving the worker. Postgres LEAST ignores a null end,
           -- so an open session remains uncapped.
           ), s.ended_at)) AS "lastActiveAt"
    FROM workers w
    -- #4273: only the sessions that can change an answer. Every open session stays (live, holdsOpen, bound and the binding's
    -- family, model and report time come from open sessions alone). An ENDED session reaches only lastActiveAt, as
    -- LEAST(GREATEST(started_at, ...), ended_at), which is at least its own started_at and at most its ended_at; so an
    -- ended session that ended BEFORE the worker's latest start is beaten by that later session (whose activity is at least
    -- its own start) and cannot be the maximum. The kept ended sessions are those ending at or after that start, served
    -- by sessions_worker_ended_idx and sessions_worker_started_idx, so the rows read follow the open and overlapping
    -- sessions, never the worker's lifetime of them. A session that ended before it started (never written by the
    -- platform) does not set the latest start. #4285 (Arianna New-4): so a worker whose ONLY sessions all ended before they
    -- started has no latest start, the walk below keeps nothing, and the fold returns no row for it (before #4273 it had
    -- one, with lastActiveAt = ended_at). No real worker is affected while the platform never writes such a session.
    -- Reading every session made each liveness read, five per stall tick, grow
    -- with the App's whole session history (QA: 42,000 -> 84,000 rows on doubled history).
    JOIN LATERAL (
      SELECT s1.* FROM sessions s1
      WHERE s1.worker_id = w.id AND s1.deleted_at IS NULL AND s1.ended_at IS NULL
      UNION ALL
      -- The ended ones are walked from the newest end backwards, one index probe per step (ORDER BY ... LIMIT 1 on
      -- sessions_worker_ended_idx), and the walk stops at the first one that ends before the worker's latest start: a bare
      -- range condition leaves the planner free to read every session of the worker through sessions_worker_id_idx instead.
      SELECT k.* FROM (
        WITH RECURSIVE bound AS (
          SELECT max(x.started_at) AS at FROM sessions x
          WHERE x.worker_id = w.id AND x.deleted_at IS NULL AND (x.ended_at IS NULL OR x.ended_at >= x.started_at)
        ), walk AS (
          (SELECT t.* FROM sessions t
           WHERE t.worker_id = w.id AND t.deleted_at IS NULL AND t.ended_at IS NOT NULL
           ORDER BY t.ended_at DESC, t.id DESC LIMIT 1)
          UNION ALL
          SELECT n.* FROM walk, bound, LATERAL (
            SELECT t.* FROM sessions t
            WHERE t.worker_id = w.id AND t.deleted_at IS NULL AND t.ended_at IS NOT NULL
              AND (t.ended_at, t.id) < (walk.ended_at, walk.id)
            ORDER BY t.ended_at DESC, t.id DESC LIMIT 1
          ) n
          WHERE walk.ended_at >= bound.at
        )
        SELECT walk.* FROM walk, bound WHERE walk.ended_at >= bound.at
      ) k
    ) s ON true
    LEFT JOIN LATERAL (
      -- #4397 (supersedes #1952's max(created_at + interval '0'), which read EVERY activity row of every open session
      -- and was the leading suspect for the 2026-11-17 P2028 incident): ONE probe of the partial
      -- usage_events_session_activity_idx per session, newest first, LIMIT 1.
      -- Two things are load-bearing and pinned in 1903-session-activity-index.test.ts:
      --  * The session key is a RANGE (>= s.id AND <= s.id), not "= s.id". With an equality the planner treats
      --    session_id as a constant and DROPS it from ORDER BY, so "ORDER BY created_at DESC LIMIT 1" can be served by
      --    walking usage_events_created_at_idx backwards, which for a session with no (or ancient) activity reads the
      --    whole index: the 2026-10-14 outage, and skewed statistics choose it even with the index below present
      --    (#1952, findings:minmax-per-session-probe-walks-created-at-index). A range leaves session_id in the sort, so
      --    only a (session_id, created_at) index can give the order and no created_at-only index has a path.
      --  * The WHOLE drives-only filter (counts_as_activity and the #4271 exclusion) sits BEFORE the LIMIT, so the one
      --    row returned is the newest QUALIFYING row, never the newest row (cor:agt:020:11 rules 1, 3; NULL, i.e. no
      --    row, for a never-driven session, rule 4). Same predicate as isSessionLive: do not fork it.
      SELECT e.created_at AS max_created
      FROM usage_events e
      -- #1653 / DY-2: only events written while the session was live count.
      -- #1903: served by the partial usage_events_session_activity_idx
      -- (post-push.sql).
      WHERE e.session_id >= s.id AND e.session_id <= s.id AND e.counts_as_activity
        -- #4271: a session that ended, was not auto-expired and whose updated_at is at or past its end is already
        -- capped by its own stamps: LEAST(GREATEST(started_at, updated_at, x), ended_at) = ended_at for any x, and
        -- live / holdsOpen / bound need an open row. Its usage events cannot change any column, so they are not read
        -- (a condition on the outer row only: a one-time filter, no scan). Reading them made every roster grow with
        -- the App's whole usage history.
        -- COALESCE: a NULL updated_at (or end) proves nothing closed, so the session's events are read (#4272 QA P2:
        -- without it the comparison is NULL, NOT NULL is NULL, and the WHERE dropped them).
        AND NOT COALESCE(s.ended_at IS NOT NULL AND s.auto_expired_at IS NULL AND s.updated_at >= s.ended_at, false)
      ORDER BY e.session_id DESC, e.created_at DESC
      LIMIT 1
    ) ue ON true
    WHERE ${scope} AND s.deleted_at IS NULL
    GROUP BY s.worker_id
  `;
}

/**
 * #4271: ONE App-wide activity fold shared by every liveness read inside one read-only roster pass. The roster reached
 * this aggregate four times per call (work states, availability and both stall-input passes), each a full fold. Shared
 * only inside one TRANSACTION, only at the pass's own instant, and only for workers of that App; any other read falls
 * through to its own query (each boundary pinned in sharedWorkerActivity4276.test.ts). Keyed by the transaction
 * client, so concurrent requests on the shared client never see it.
 *
 * What one fold means depends on the transaction's isolation (#4276, Clark's #4272 blind note). Both callers of
 * `loadTeamRoster` read at RepeatableRead: the person path (`withRosterAppRead`) and the run-tool path
 * (`teamSnapshotTools.ts` through `inRunTeamReadTx`, which opens `inAnchoredAppTx` with `coherentRunRead`). There the
 * transaction is one snapshot, so the shared answer is the one every reader would have computed. A caller at Read
 * Committed (each statement its own snapshot) would get ONE statement's answer for every reader instead: no less
 * consistent than separate folds, but not a transaction-wide snapshot.
 */
const sharedActivity = new WeakMap<object, { appId: string; at: number; workerIds: Set<string>; fold: Promise<Map<string, WorkerActivity>> }>();

/** Run `read` with one shared activity fold of `appId` at `now` (see {@link sharedActivity}); `db` must be a transaction. */
export async function withSharedWorkerActivity<T>(db: Prisma.TransactionClient, appId: string, now: Date, read: () => Promise<T>): Promise<T> {
  // A transaction client has no $transaction of its own; on the shared client the memo would cross requests.
  if (sharedActivity.has(db) || typeof (db as { $transaction?: unknown }).$transaction === 'function') return read();
  const workers = await db.worker.findMany({ where: { appId }, select: { id: true } });
  const fold = queryWorkerActivity({ db } as unknown as Context, Prisma.sql`w.app_id = ${appId}`, now);
  fold.catch(() => undefined); // awaited by its readers; never an unhandled rejection
  sharedActivity.set(db, { appId, at: now.getTime(), workerIds: new Set(workers.map((w) => w.id)), fold });
  try {
    return await read();
  } finally {
    sharedActivity.delete(db);
  }
}

/** One aggregate query for the bounded #1344 page, never one per App/worker. */
export async function loadWorkersActivity(
  ctx: Context,
  workerIds: string[],
  now = new Date(),
): Promise<Map<string, WorkerActivity>> {
  if (workerIds.length === 0) return new Map();
  const shared = sharedActivity.get(ctx.db);
  if (shared && shared.at === now.getTime() && workerIds.every((id) => shared.workerIds.has(id))) {
    const fold = await shared.fold;
    return new Map(workerIds.flatMap((id) => (fold.has(id) ? [[id, fold.get(id)!] as const] : [])));
  }
  return queryWorkerActivity(
    ctx,
    Prisma.sql`w.id IN (${Prisma.join(workerIds)})`,
    now,
  );
}

/**
 * Driving state for EVERY worker of one App (hadron-cli#487).
 *
 * Ada's finding is that a coordinator cannot tell "dispatched and pending" from
 * "dispatched into the void": ten issues went to a worker whose entire history
 * was two sessions of 2m26s and 41s, and `worker list` renders that identically
 * to a worker driven yesterday. The join already existed — `startSession`
 * computes it for the takeover prompt — so only the READ surface was missing.
 *
 * Loaded per APP rather than per worker on purpose. A roster is the calling
 * shape, and a field resolver that queried per worker would issue one query per
 * row, concurrently, up to the 200-item page cap — the N+1 that PR #1000's
 * review pulled out of the MCP roster twice already.
 *
 * Memoized ONLY inside a query, for the reason `loadAppRepoAffinity` states: a
 * request-scoped memo over data the same request can WRITE is stale by
 * construction, and `startSession` / `endSession` write exactly this. A mutation
 * pays the re-read rather than answering from a cache it just invalidated.
 */
export async function loadAppWorkerActivity(
  ctx: Context,
  appId: string,
  opts?: { memoize?: boolean; now?: Date },
): Promise<Map<string, WorkerActivity>> {
  const now = opts?.now ?? new Date();
  type Cache = Map<string, Promise<Map<string, WorkerActivity>>>;
  const holder = ctx as Context & { workerActivityCache?: Cache };
  const cache = opts?.memoize ? (holder.workerActivityCache ??= new Map()) : null;
  const cached = cache?.get(appId);
  if (cached) return cached;

  const shared = sharedActivity.get(ctx.db);
  const pending = shared && shared.appId === appId && shared.at === now.getTime()
    ? shared.fold.then((fold) => new Map(fold))
    : queryWorkerActivity(ctx, Prisma.sql`w.app_id = ${appId}`, now);

  cache?.set(appId, pending);
  return pending;
}

/**
 * #2138 §3.4 — every worker's check status in one App, loaded per APP for the
 * same reason as `loadAppWorkerActivity` (a roster is the calling shape), and
 * memoized only inside a query, for the same reason too. The team channel is
 * the one the team chat reads and writes (`locateTeamChatChannel`); only a
 * check of THAT channel counts.
 */
export async function loadAppWorkerCheckStatuses(
  ctx: Context,
  appId: string,
  opts?: { memoize?: boolean; now?: Date },
): Promise<Map<string, WorkerCheckStatus>> {
  const now = opts?.now ?? new Date();
  type Cache = Map<string, Promise<Map<string, WorkerCheckStatus>>>;
  const holder = ctx as Context & { workerCheckStatusCache?: Cache };
  const cache = opts?.memoize ? (holder.workerCheckStatusCache ??= new Map()) : null;
  const cached = cache?.get(appId);
  if (cached) return cached;

  const pending = (async () => {
    // Dynamic: resolvers.teamChat imports this module.
    const { locateTeamChatChannel } = await import('./resolvers.teamChat.js');
    const channel = await locateTeamChatChannel(ctx, appId);
    return loadWorkerCheckStatuses(ctx.db, { appId, teamChannelId: channel?.channelId ?? null, now });
  })();

  cache?.set(appId, pending);
  return pending;
}

/**
 * #983 review (Codex + Copilot P1): `Session.worker` made Worker rows
 * reachable by principals the worker queries never admitted —
 * `sessionScopeFilter` admits ANY org member (READER included), and a
 * self-attributed session stays readable by its user after they leave the
 * App. Attribution needs only the IDENTITY scalars (name, role, appId,
 * retiredAt); the WORKING-STATE fields — `prompt`, `memoryId` — must stay behind the worker read gate, masked to null on
 * deny (the #552 posture applied field-level, like Worker.app/agent).
 * Memoized per request+App: one gate check covers a whole session page.
 */
/**
 * #2971 — what the workers of ONE `workers` page share while their `prompt` is composed. It is created by the page
 * resolution, carried on that page's rows under a reserved string key (`PAGE_MEMO`), and unreachable from ctx, so it dies with the page: a mutation
 * that edits a persona and then reads a page in the same request builds a new memo and reads the new Agent row, and no
 * briefing is cached (cor:agt:020:01).
 *
 * SHARED (the same input for every worker of the page, read only AFTER that worker passed the worker read gate, which
 * `composeWorkerPrompt` judges before it touches the memo): the Agent row by its placed id, the install- and Agent-level
 * served prompt per (App, Agent) with a typed refusal kept as a refusal, and the viewer's and each holder's
 * accessible-memory sets inside the register evaluation.
 *
 * PER WORKER, never memoized: the worker read gate, the open-session placement, the USER-owned Agent template gate
 * (#1764), the worker's own boot-prompt pointer, the recorded revision and SESSION_UNRECORDED, the platform variables
 * and the register itself (evaluated for the worker's own holder).
 */
export interface WorkerPromptPageMemo {
  agent(ctx: Context, agentId: string): Promise<PromptAgentRow | null>;
  served: PageServedMemo;
  registerShare: RegisterPageShare;
}
export type PromptAgentRow = { personaRole: string | null; updatedAt: Date | null; ownerUserId: string | null; name: string; urn: string };

/** The page memo's property on a served row (the `__heldWorkerActivity` precedent): a plain key, never ctx. */
const PAGE_MEMO = '__workerPromptPageMemo' as const;

function readPromptAgent(ctx: Context, agentId: string): Promise<PromptAgentRow | null> {
  return ctx.db.agent.findUnique({
    where: { id: agentId },
    select: { personaRole: true, updatedAt: true, ownerUserId: true, name: true, urn: true },
  });
}

function newWorkerPromptPageMemo(viewer: Context): WorkerPromptPageMemo {
  const agents = new Map<string, Promise<PromptAgentRow | null>>();
  return {
    agent(ctx, agentId) {
      let held = agents.get(agentId);
      if (!held) {
        held = readPromptAgent(ctx, agentId);
        agents.set(agentId, held);
        held.catch(() => agents.delete(agentId));
      }
      return held;
    },
    served: new Map(),
    registerShare: { viewer, sets: new Map(), participant: new Map() },
  };
}

/** The memo a page row carries, honoured only for the caller the page was built for: another ctx composes alone. */
function pageMemoOf(ctx: Context, worker: object): WorkerPromptPageMemo | null {
  const memo = (worker as { [PAGE_MEMO]?: WorkerPromptPageMemo })[PAGE_MEMO];
  return memo && memo.registerShare.viewer === ctx ? memo : null;
}

/** The worker's own pointer columns when the row carries them (a page's row does), else undefined: the serve reads them. */
function pointerColumnsOf(worker: { bootPromptNodeId?: string | null; bootPromptUrn?: string | null }) {
  return worker.bootPromptNodeId === undefined ? undefined : { bootPromptNodeId: worker.bootPromptNodeId ?? null, bootPromptUrn: worker.bootPromptUrn ?? null };
}

/**
 * #1090 — one composition of a worker's boot prompt, with the freshness facts
 * a holder needs to tell whether the text is current. `renderedAt` is stamped
 * once the text exists (an up-front clock could predate a concurrent template
 * edit the same query picked up — review P2); `roleAgentUpdatedAt` comes from
 * the SAME agent read that supplied the template, so the stamp describes the
 * template actually rendered — a parallel agent read could race an edit and
 * label an older prompt with a newer time (Andi, #2853). It is the Agent
 * row's generic `updatedAt` (nullable), NOT a proven boot-prompt edit
 * time. Text is null when no prompt is served — in that case callers show no
 * stamps.
 */
export async function composeWorkerPrompt(
  ctx: Context,
  worker: { id: string; appId: string; agentId: string; name: string; slug?: string; role: string | null; signature: string; trailer: string; reportsToWorkerId?: string | null; bootPromptNodeId?: string | null; bootPromptUrn?: string | null },
  opts?: { llmModel?: string | null },
): Promise<{ text: string | null; renderedAt: Date; roleAgentUpdatedAt: Date | null; refusal?: string | null }> {
  // #2971: a row served by a `workers` page carries that page's memo; any other row composes alone, exactly as before.
  const memo = pageMemoOf(ctx, worker);
  // Working-state path: the composed boot prompt embeds the agent's persona
  // template, which this loads WITHOUT the Agent read gate — so every caller
  // must sit behind the worker read gate itself (#983 review; see
  // maySeeWorkerInternals).
  if (!(await maySeeWorkerInternals(ctx, worker.appId))) {
    return { text: null, renderedAt: new Date(), roleAgentUpdatedAt: null };
  }
  // #2458 (cor:dmo:050:11): the worker's own open session finishes under the agent and role it was bound with, so a shed
  // recovery reloads the old briefing until the next bind. Every other reader renders the live row.
  const placed = ctx.sessionId ? await openSessionPlacement(ctx.db, worker.id, ctx.sessionId) : null;
  // The spread is shallow on purpose: everything agent-derived below is re-read from `worker.agentId`/`role`.
  if (placed) worker = { ...worker, agentId: placed.agentId, role: placed.role };
  const agent = memo ? await memo.agent(ctx, worker.agentId) : await readPromptAgent(ctx, worker.agentId);
  // #1764 (Riana P1): the App's participants now include a user-owned App's members, but a USER-owned Agent stays
  // owner-only (spec 047) — its template is read by the owner, or by whoever holds the worker cast from it (the person
  // driving the name), never by a member through this nested field. The gate above is App participation; this is the
  // underlying entity's. An org-owned Agent's template is unchanged.
  if (agent?.ownerUserId != null && !(await mayReadUserOwnedAgentTemplate(ctx, worker.id, agent.ownerUserId))) {
    return { text: null, renderedAt: new Date(), roleAgentUpdatedAt: null };
  }
  const role = worker.role ?? agent?.personaRole ?? '';
  // #2042 (cor:dmo:150:08): the platform variables, filled now, at this bind, from the worker being bound.
  const platform = await workerPlatformValues(ctx, worker, agent, role, opts?.llmModel);
  // Spec 049 Phase 6: the register block is DERIVED data appended through the
  // one composition point (`renderDerivedBlocks`), never authored prompt text
  // — evaluated for the Worker's durable holder, so an admin reading another
  // Worker's briefing sees that Worker's standing, not the admin's.
  const derived = renderDerivedBlocks(await resolveRegister(ctx.db, { attendee: { workerId: worker.id }, actor: ctx, accessActor: 'ATTENDEE', shared: memo?.registerShare }));
  // #2047 (S10): the prompt is the pointed-to compiled node's approved revision, as-is (#2712 retired the serving switch
  // and the literal prompts). A refusal reads as no briefing with its code, so a read never throws where a bind would
  // have refused.
  const served = await readServedWorkerText(ctx, worker, agent?.name ?? '', platform, memo ? { memo: memo.served, workerPointer: pointerColumnsOf(worker) } : undefined);
  const text = served.text === null ? null : !derived ? served.text : `${served.text}\n\n${derived}`;
  // #1090 review (Andi, P2): stamp the render time AFTER the text exists, so renderedAt is a lower bound the printed
  // text and its Agent stamp both satisfy.
  return { text, renderedAt: new Date(), roleAgentUpdatedAt: agent?.updatedAt ?? null, refusal: served.refusal };
}


/**
 * #2969 (cor:agt:040:04, the rendered-values bullet): the worker's signature and trailer, filled as the served boot
 * prompt fills them. The gates are `composeWorkerPrompt`'s, step for step, so a reader gets a line exactly when the
 * prompt that carries it would be served to them: worker internals, then (for a user-owned Agent) the owner-or-holder
 * check, because a signature can hold `{{agent.name}}`. The session placement is the prompt's, so `{{worker.role}}`
 * agrees with it after a role change, and the caller's own recorded bind keeps the values it was served (a rename does
 * not rewrite a session's briefing). Null for both when any gate refuses; never a new refusal.
 */
type RenderableWorker = { id: string; appId: string; agentId: string; name: string; slug?: string; role: string | null; signature: string; trailer: string; reportsToWorkerId?: string | null };

export async function renderWorkerLines(
  ctx: Context,
  worker: RenderableWorker,
): Promise<{ signature: string; trailer: string } | null> {
  if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
  const placed = ctx.sessionId ? await openSessionPlacement(ctx.db, worker.id, ctx.sessionId) : null;
  if (placed) worker = { ...worker, agentId: placed.agentId, role: placed.role };
  const memo = pageMemoOf(ctx, worker);
  const agent = memo ? await memo.agent(ctx, worker.agentId) : await readPromptAgent(ctx, worker.agentId);
  if (agent?.ownerUserId != null && !(await mayReadUserOwnedAgentTemplate(ctx, worker.id, agent.ownerUserId))) return null;
  const role = worker.role ?? agent?.personaRole ?? '';
  const platform = await workerPlatformValues(ctx, worker, agent, role, undefined);
  const recorded = ctx.sessionId
    ? await ctx.db.servedPrompt.findFirst({ where: { sessionId: ctx.sessionId, workerId: worker.id }, orderBy: { ordinal: 'desc' } })
    : null;
  const values = recorded ? { ...platform, ...((recorded.variables ?? {}) as Record<string, string>) } as PlatformVariableValues : platform;
  return { signature: values['worker.signature'], trailer: values['worker.trailer'] };
}


/**
 * #2047 — the text a read of a worker's briefing shows. A worker's own OPEN session finishes under the
 * revision it was bound with (its record), so a recompile approved mid-session reaches the NEXT bind, never this one;
 * a session whose recorded revision was deleted reads `BOOT_PROMPT_RECORDED_REVISION_DELETED` and nothing newer. With no
 * record to hold it to (a preview, a worker not bound) the read resolves what a bind would be served now, and records nothing.
 */
async function readServedWorkerText(
  ctx: Context,
  worker: { id: string; appId: string; agentId: string },
  agentName: string,
  platform: PlatformVariableValues,
  page?: Parameters<typeof resolveServedBootPrompt>[2],
): Promise<{ text: string | null; refusal: string | null }> {
  const where = { surface: 'bind' as const, agentName };
  const app = await ctx.db.app.findUnique({where:{id:worker.appId},select:{organizationId:true,ownerUserId:true}});
  if (app && !(await personalOrgAgentServeAllowed(ctx.db, app, worker.agentId, ctx.userId))) return { text: null, refusal: 'FORBIDDEN' };
  try {
    const recorded = ctx.sessionId
      ? await ctx.db.servedPrompt.findFirst({ where: { sessionId: ctx.sessionId, workerId: worker.id }, orderBy: { ordinal: 'desc' } })
      : null;
    if (recorded) {
      const content = await readRecordedRevisionContent(ctx.db, recorded.compiledNodeId, recorded.servedRevSeq);
      if (content === null) throw bootPromptRefusal('BOOT_PROMPT_RECORDED_REVISION_DELETED', where);
      // The values the bind filled, not today's: a session finishes under the briefing it was given (a rename or a new
      // reports-to must not rewrite it). Today's values fill only a variable the record does not hold.
      const values = { ...platform, ...((recorded.variables ?? {}) as Record<string, string>) } as PlatformVariableValues;
      return { text: applyRecordedVariables(content, values), refusal: null };
    }
    // An open session of THIS worker with no record began before serving was activated. It is never silently upgraded to
    // the current revision (Attach v3 §5): it reads no prompt and a typed notice until it rebinds.
    if (ctx.sessionId) {
      const own = await ctx.db.session.findFirst({ where: { id: ctx.sessionId, workerId: worker.id, endedAt: null }, select: { id: true } });
      if (own) return { text: null, refusal: 'SESSION_UNRECORDED' };
    }
    const served = await resolveServedBootPrompt(ctx.db, workerServeTarget(worker, agentName), page);
    return { text: applyPlatformVariables(served.content, platform), refusal: null };
  } catch (err) {
    const code = (err as { extensions?: { code?: unknown } }).extensions?.code;
    if (typeof code === 'string' && code.startsWith('BOOT_PROMPT_')) return { text: null, refusal: code };
    throw err;
  }
}

/**
 * #2708 — the serve target of a worker's NEXT bind: exactly what `serveBindInTransaction` passes for that worker (surface
 * `bind`, its App, its Agent, its own pointer first). Shared by `describeServedWorker` and `Worker.bootPromptServe`.
 */
export function workerServeTarget(worker: { id: string; appId: string; agentId: string }, agentName: string): ServeTarget {
  return { surface: 'bind', appId: worker.appId, agent: { id: worker.agentId, name: agentName }, workerId: worker.id };
}

/**
 * #2047 — what a worker would be served now, as the text `hadron_get_worker` prints: the pointer level that decides, the
 * revision served and the lint state of its root source, or the refusal a bind would get. Also the revision recorded for
 * the worker's latest open session (a session finishes under the revision it was bound with). Behind the worker
 * read gate; ids only, never a loc or text beyond what `Worker.servedPrompt` already shows.
 */
export async function describeServedWorker(
  ctx: Context,
  worker: { id: string; appId: string; agentId: string },
): Promise<string> {
  if (!(await maySeeWorkerInternals(ctx, worker.appId))) return '';
  const agent = await ctx.db.agent.findUnique({ where: { id: worker.agentId }, select: { name: true } });
  const agentName = agent?.name ?? '';
  let line: string;
  // #2708: the same decision Worker.bootPromptServe returns, through the one seam (the bind's own resolver).
  const outcome = await previewServedBootPrompt(ctx.db, workerServeTarget(worker, agentName));
  if (outcome.served) {
    const served = outcome.served;
    line = `\nServed boot prompt: ${served.pointerLevel} pointer, compiled node ${served.compiledNodeId}, revision ${served.servedRevSeq} (provenance from compile revision ${served.provenanceRevSeq}).`;
    line += '\nCurrent prompt lint (compile revision ' + served.provenanceRevSeq + '):' + (renderLintWarnings(await (await import('../../../lib/compiledBootPromptLint.js')).lintCompiledRevision(ctx, served.compiledNodeId, served.provenanceRevSeq)) || '\nNo lint warnings.');
  } else {
    line = `\nServed boot prompt: NOT SERVEABLE — ${outcome.refusal}. A bind would be refused.`;
  }
  const recorded = await servedPromptOwnerFields.workerServedPrompt(worker, {}, ctx);
  if (recorded) {
    line += `\nThe worker's open session was served revision ${recorded.servedRevSeq} (${recorded.pointerLevel} pointer) and finishes under it.`;
    line += `\nServed prompt lint (compile revision ${recorded.provenanceRevSeq}):` + (renderLintWarnings(await (await import('../../../lib/compiledBootPromptLint.js')).lintCompiledRevision(ctx, recorded.compiledNodeId, recorded.provenanceRevSeq)) || '\nNo lint warnings.');
  }
  return line;
}

/**
 * #2047 — a bind's serve, run INSIDE the bind's transaction after the session row exists: resolve, refuse with the typed
 * refusal (which rolls the whole bind back, so a refused bind leaves no session and no record), fill the platform
 * variables from the worker being bound and write the immutable record.
 */
export async function serveBindInTransaction(
  tx: Prisma.TransactionClient,
  ctx: Context,
  bind: { sessionId: string; workerId: string; appId: string; agentId: string; llmModel: string | null },
): Promise<void> {
  const [worker, agent] = await Promise.all([
    tx.worker.findUniqueOrThrow({ where: { id: bind.workerId } }),
    tx.agent.findUniqueOrThrow({ where: { id: bind.agentId }, select: { name: true, urn: true, personaRole: true } }),
  ]);
  const served = await resolveServedBootPrompt(tx, workerServeTarget({ id: bind.workerId, appId: bind.appId, agentId: bind.agentId }, agent.name));
  const role = worker.role ?? agent.personaRole ?? '';
  const variables = await workerPlatformValues({ ...ctx, db: tx as never }, worker, agent, role, bind.llmModel);
  await recordServedPrompt(tx, { kind: 'BIND', sessionId: bind.sessionId, appId: bind.appId, agentId: bind.agentId, workerId: bind.workerId }, served, { ...variables });
}

/**
 * #2042 — the values of the platform variables for a worker bind. Bottom-up: the worker's own value, else the Agent's.
 * Stored signature/trailer templates are pre-rendered without recursive expansion (#1602). The reports-to name rides the
 * worker-visibility gate the caller already passed (same App), and `session.llmModel` is the bind's session model:
 * passed in by the bind that just created the session, else the newest open session's.
 */
export async function workerPlatformValues(
  ctx: Context,
  worker: { id: string; slug?: string; appId: string; name: string; signature: string; trailer: string; reportsToWorkerId?: string | null },
  agent: { name: string; urn: string; personaRole: string | null } | null,
  role: string,
  llmModel: string | null | undefined,
): Promise<PlatformVariableValues> {
  const reportsTo = worker.reportsToWorkerId
    ? await ctx.db.worker.findFirst({ where: { id: worker.reportsToWorkerId, appId: worker.appId }, select: { name: true } })
    : null;
  const model = llmModel !== undefined
    ? llmModel
    : (await ctx.db.session.findFirst({
        where: { workerId: worker.id, endedAt: null },
        orderBy: { startedAt: 'desc' },
        select: { llmModel: true },
      }))?.llmModel;
  const urn = worker.slug ? await resolveWorkerUrnField({ appId: worker.appId, slug: worker.slug }, ctx) : null;
  return withWorkerSignatures({
    'worker.name': worker.name,
    'worker.role': role,
    'agent.name': agent?.name ?? '',
    'worker.reportsTo.name': reportsTo?.name ?? '',
    'worker.signature': '',
    'worker.trailer': '',
    'worker.url': (urn ? portalUrlForUrn(urn) : null) ?? '',
    'session.llmModel': model ?? '',
  }, worker);
}

/** The owner of a user-owned Agent, or the person holding the worker cast from it; never under impersonation. */
async function mayReadUserOwnedAgentTemplate(ctx: Context, workerId: string, agentOwnerUserId: string): Promise<boolean> {
  if (!ctx.userId || ctx.impersonation) return false;
  if (ctx.userId === agentOwnerUserId) return true;
  const w = await ctx.db.worker.findUnique({ where: { id: workerId }, select: { heldByUserId: true } });
  return w?.heldByUserId === ctx.userId;
}

/** Live group resolution, shared by Worker fields and the roster's repeatable-read snapshot. */
export async function loadAppModelGroups(ctx: Context, appId: string, memoize = false): Promise<EffectiveModelGroup[]> {
  type Cache = Map<string, Promise<EffectiveModelGroup[]>>;
  const holder = ctx as Context & { workerModelGroupsCache?: Cache };
  const cache = memoize ? (holder.workerModelGroupsCache ??= new Map()) : null;
  const cached = cache?.get(appId);
  if (cached) return cached;
  const pending = (async () => {
    let teamAgentId: string | null = null;
    try { teamAgentId = (await locateTeamAgent(ctx, appId, undefined)).id; }
    catch (error) {
      if (!(error instanceof GraphQLError && error.extensions?.code === 'TEAM_AGENT_NOT_FOUND')) throw error;
    }
    return effectiveModelGroups(ctx.db, appId, teamAgentId);
  })();
  cache?.set(appId, pending);
  return pending;
}

export async function maySeeWorkerInternals(ctx: Context, appId: string): Promise<boolean> {
  type Cache = Map<string, Promise<boolean>>;
  const holder = ctx as Context & { workerInternalsCache?: Cache };
  const cache = (holder.workerInternalsCache ??= new Map());
  let pending = cache.get(appId);
  if (!pending) {
    pending = (async () => {
      const app = await ctx.db.app.findUnique({ where: { id: appId } });
      if (!app || app.deletedAt) return false;
      try {
        await requireWorkerReadAccess(ctx, app);
        return true;
      } catch {
        return false;
      }
    })();
    cache.set(appId, pending);
  }
  return pending;
}

/**
 * #1149 — may this caller read the PROFILE fields of `appId`'s workers
 * (`requireWorkerProfileAccess`), request-memoized like
 * `maySeeWorkerInternals`. A field resolver consults it rather than trusting
 * the path that reached the Worker, because nested reaches (`Session.worker`,
 * `reportsTo`) were never judged by the profile gate.
 */
async function maySeeWorkerProfile(ctx: Context, appId: string): Promise<boolean> {
  type Cache = Map<string, Promise<boolean>>;
  const holder = ctx as Context & { workerProfileCache?: Cache };
  const cache = (holder.workerProfileCache ??= new Map());
  let pending = cache.get(appId);
  if (!pending) {
    pending = (async () => {
      const app = await ctx.db.app.findUnique({ where: { id: appId } });
      // A deleted App is the gate's own first refusal; judged there, once.
      if (!app) return false;
      try {
        await requireWorkerProfileAccess(ctx, app);
        return true;
      } catch (e) {
        if (!isAppGateRefusal(e)) throw e;
        return false;
      }
    })();
    cache.set(appId, pending);
  }
  return pending;
}

/**
 * Seed request caches only with facts already proved by heldWorkers' shared
 * authorization predicate. This removes per-App field-resolution queries from
 * the cross-App page without changing what any other Worker surface may see.
 */
function primeHeldWorkerCaches(
  ctx: Context,
  apps: Array<{ appId: string; appUrn: string }>,
): void {
  type BoolCache = Map<string, Promise<boolean>>;
  type UrnCache = Map<string, Promise<string | null>>;
  const holder = ctx as Context & {
    workerInternalsCache?: BoolCache;
    workerProfileCache?: BoolCache;
    workerAppUrnCache?: UrnCache;
  };
  const access = (holder.workerInternalsCache ??= new Map());
  // #1149: the profile gate admits a superset of the participant gate, so a
  // participant proved here is a profile reader too.
  const profile = (holder.workerProfileCache ??= new Map());
  const urns = (holder.workerAppUrnCache ??= new Map());
  for (const app of apps) {
    access.set(app.appId, Promise.resolve(true));
    profile.set(app.appId, Promise.resolve(true));
    urns.set(app.appId, Promise.resolve(app.appUrn));
  }
}

/**
 * The App's `urn` COLUMN, read for URN composition. Only the column — never the
 * App object, which would hand the caller App.keys / App.members
 * (findings:broadening-read-gate-leaks-nested-objects, #552).
 *
 * Memoized per request+App, and ONLY inside a query (#1026). Both halves matter:
 *
 *   - memoized, because `Worker.urn` and `Worker.portalUrl` each need it, and a
 *     roster selecting both would otherwise run TWO identical App lookups per
 *     worker — concurrently, up to the 200-item page cap. That is the defect PR
 *     #1000's review already caught once on this exact lookup; adding a second
 *     URN-shaped field without a memo would reintroduce it at double the width.
 *   - query-only, because `updateApp` can write a new `urn`, so a request-scoped
 *     memo over it is stale by construction in a mutation. Same rule, and the
 *     same reason, as the `repos` affinity memo below: a mutation pays the
 *     re-read rather than serving its own stale answer.
 *
 * `info` is absent when an MCP tool calls the field resolver directly, which
 * lands on the un-memoized path — the safe direction.
 */
async function loadAppUrnForWorker(
  ctx: Context,
  appId: string,
  opts: { memoize: boolean },
): Promise<string | null> {
  type Cache = Map<string, Promise<string | null>>;
  const read = async (): Promise<string | null> => {
    const app = await ctx.db.app.findUnique({ where: { id: appId }, select: { urn: true } });
    return app?.urn ?? null;
  };
  if (!opts.memoize) return read();
  const holder = ctx as Context & { workerAppUrnCache?: Cache };
  const cache = (holder.workerAppUrnCache ??= new Map());
  let pending = cache.get(appId);
  if (!pending) {
    pending = read();
    cache.set(appId, pending);
  }
  return pending;
}

/**
 * The worker's URN, `hrn:worker:<root>:<app-slug>:<slug>` (#991) — COMPUTED from
 * the App's URN plus the stored `slug`, never a column, so a worker is
 * addressable context-free (`workerRef`, `resolveUrn`, a portal link) without
 * the caller holding its cuid.
 *
 * Shared by `Worker.urn` and `Worker.portalUrl` (#1026) so the identifier a
 * worker prints and the link that opens it can never disagree about what they
 * address — the same reason `Node.urn` and `Node.portalUrl` share
 * `resolveNodeUrnField`.
 *
 * Null rather than an error when the App's URN isn't the flat `<root>:<slug>`
 * pair the fixed arity needs (a legacy row the #697 backfill left behind) — an
 * unaddressable worker is a gap, not a query failure.
 */
async function resolveWorkerUrnField(
  worker: { appId: string; slug: string },
  ctx: Context,
  info?: { operation?: { operation?: string } },
): Promise<string | null> {
  const appUrn = await loadAppUrnForWorker(ctx, worker.appId, {
    memoize: info?.operation?.operation === 'query',
  });
  if (appUrn === null) return null;
  try {
    return composeWorkerUrn(normalizeUrnForLookup(appUrn), worker.slug);
  } catch {
    return null;
  }
}

const workerAvailabilityOf = tickBatch<string, Record<string, unknown> | null>(async (ctx, ids) => {
  const rows = await ctx.db.workerAvailability.findMany({ where: { workerId: { in: ids } } });
  // inEffect needs session activity; read it once for the whole batch (the roster does the same) and carry the
  // answer on the row so WorkerAvailability.inEffect issues no per-worker aggregate.
  const now = new Date();
  const activity = await loadWorkersActivity(ctx, rows.map((r) => r.workerId), now);
  return new Map(
    rows.map((r) => [
      r.workerId,
      { ...r, __inEffect: recordInEffect(r, now, activity.get(r.workerId)?.lastActiveAt ?? null) } as Record<string, unknown>,
    ]),
  );
}, null);

export const workerFieldResolvers = {
  /**
   * #1073 — the release receipt's holder, resolved lazily as a SANITIZED
   * projection (`ReleasedFromUser`), not as a `User`.
   *
   * The mutation returns `releasedFromUserId`; this loads the row only when a
   * client actually selects `releasedFrom`, so a caller that just wants
   * `forced` / `notified` pays no extra query. Null propagates unchanged,
   * which is the idempotent "nothing was released" case.
   *
   * **Why not `User`** (PR #1124 review, Codex P1 — and it disproved the
   * justification this resolver originally shipped with). That justification
   * was: the caller is the holder or an App/org ADMIN, and that audience can
   * already read the same object through `AppMember.user`. Both halves fail on
   * the path that matters:
   *
   * - `leaveApp` DELETES the `AppMember` row and does not touch the hold, so an
   *   app-only holder who has left keeps the name with no membership row behind
   *   it. That is the departed colleague — the exact case force-release exists
   *   to serve — and for them the `AppMember.user` route does not exist.
   * - `Worker` only ever exposed `heldByUserId`, a bare id. There was no path
   *   from this surface to a `User` at all, so returning one would have been a
   *   NEW disclosure rather than an inherited one.
   *
   * And what it discloses is not nothing: `User`'s gated fields are `name`,
   * `email`, `googleId`, `appleId`; `policy`, `identityProvider`, `externalId`,
   * `githubId`, `githubUsername`, `roles` and `maxReferrals` default-resolve
   * with no gate of their own, because they lean on the surface that returned
   * the object. That is the AGENTS.md invariant verbatim — relaxing a read gate
   * re-derives the whole field surface it admits.
   *
   * So: id / handle / urn, plus `name` behind the SAME shared `#384` gate it
   * has on `User` rather than a second copy of the rule (a bespoke per-resolver
   * gate drifts). An admin releasing someone who has left the org sees a null
   * name and still learns who they released.
   */
  ReleaseWorkerPayload: {
    releasedFrom: async (
      parent: { releasedFromUserId?: string | null },
      _args: unknown,
      ctx: Context,
    ) => {
      if (!parent.releasedFromUserId) return null;
      return ctx.db.user.findUnique({
        where: { id: parent.releasedFromUserId },
        // Selected, not spread: a projection that reads the whole row is one
        // schema change away from leaking the field it forgot to think about.
        select: { id: true, handle: true, name: true },
      });
    },
  },
  ReleasedFromUser: {
    urn: (u: { handle?: string | null }) => userUrn(u.handle),
    /** The #384 gate, reused — see `User.name` in resolvers.types.ts. */
    name: async (u: { id: string; name?: string | null }, _args: unknown, ctx: Context) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.name ?? null) : null,
  },
  /**
   * #2223 — `heldBy` on the roster. The producer (the roster leaf) has already put `name` through the shared
   * #384 gate in bulk, so only the derived URN is resolved here.
   */
  WorkerHolder: {
    urn: (u: { handle?: string | null }) => userUrn(u.handle),
  },
  Worker: {
    /**
     * #3865: the worker's stored availability record (reason, setter, set-at), the same record and type
     * `TeamRosterEntry.availability` and `teamAvailability` return. Worker internals gate: null for a reader who
     * may not see them, and null when the worker has no record. One batched read per request (no per-row query).
     */
    availability: async (w: { id: string; appId: string }, _: unknown, ctx: Context) =>
      (await maySeeWorkerInternals(ctx, w.appId)) ? workerAvailabilityOf(ctx, w.id) : null,
    /** #2047: the record of the open session, self-authorized (worker internals). */
    servedPrompt: servedPromptOwnerFields.workerServedPrompt,
    promptLintWarnings: async (w: { id: string; appId: string }, args: { first?: number | null; after?: string | null }, ctx: Context) => {
      const rec = await servedPromptOwnerFields.workerServedPrompt(w, {}, ctx);
      return rec ? (await import('../../../lib/compiledBootPromptLint.js')).lintCompiledRevision(ctx, rec.compiledNodeId, rec.provenanceRevSeq, args) : null;
    },
    /**
     * Scalar App identity for cross-App worker pages (#1344). Unlike
     * `Worker.app`, this never returns an App object (and therefore cannot hand
     * an AppMember-only caller App.keys/members through nested resolvers).
     * #1149: a PROFILE field, so it sits behind the profile gate, which every
     * nested reach (Session.worker) is still judged by.
     */
    appUrn: async (
      worker: { appId: string },
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string | null> => {
      if (!(await maySeeWorkerProfile(ctx, worker.appId))) return null;
      const stored = await loadAppUrnForWorker(ctx, worker.appId, {
        memoize: info?.operation?.operation === 'query',
      });
      // Canonical, as documented and as `App.urn` answers — the stored column
      // may be a legacy shape (#1347 review).
      return stored ? safeCanonicalUrn('app', stored) : null;
    },
    /** #1149 — the App's display name, a PROFILE field (see `maySeeWorkerProfile`). */
    appName: async (worker: { appId: string }, _: unknown, ctx: Context): Promise<string | null> => {
      if (!(await maySeeWorkerProfile(ctx, worker.appId))) return null;
      const app = await ctx.db.app.findUnique({ where: { id: worker.appId }, select: { name: true } });
      return app?.name ?? null;
    },
    /**
     * #1149 — the owner atom of the worker's URN (user handle or org slug), a
     * PROFILE field. Read off the SAME URN `urn` returns, so the two cannot
     * disagree, and null exactly when that URN is.
     */
    ownerName: async (
      worker: { appId: string; slug: string },
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string | null> => {
      if (!(await maySeeWorkerProfile(ctx, worker.appId))) return null;
      const urn = await resolveWorkerUrnField(worker, ctx, info);
      return urn === null ? null : parseUrnV2(urn).root;
    },
    /** #1149 — who cast the worker: WORKING STATE, masked to null (see maySeeWorkerInternals). */
    createdBy: async (worker: { appId: string; createdBy: string | null }, _: unknown, ctx: Context) =>
      (await maySeeWorkerInternals(ctx, worker.appId)) ? worker.createdBy : null,
    /** #1149 — who retired the worker: WORKING STATE, masked like createdBy. */
    retiredBy: async (worker: { appId: string; retiredBy: string | null }, _: unknown, ctx: Context) =>
      (await maySeeWorkerInternals(ctx, worker.appId)) ? worker.retiredBy : null,
    /**
     * The worker's URN (#991). See `resolveWorkerUrnField`.
     *
     * An identity scalar, ungated like `name`: it discloses the App's slug, and
     * the Worker read gate already requires participation in that App.
     */
    urn: (
      worker: { appId: string; slug: string },
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ) => resolveWorkerUrnField(worker, ctx, info),
    /**
     * #1026 — the portal link that opens this worker, so a worker signing an
     * artifact under #1008 hands over a URL instead of assembling one.
     *
     * Node reads have emitted this since #881, and every role-agent prompt on
     * this team carries the rule "never hand-build a portal link — copy the URL
     * line a node read prints". Worker reads printed the URN and no link, so
     * satisfying #1008 meant constructing `<origin>/app/u/<urn>` by hand: the
     * one thing the surrounding instruction forbids. The prompts resolved that
     * with an explicit carve-out ("the ONE portal link you may construct
     * yourself"), which teaches an exception to a rule that exists for a good
     * reason and puts the portal origin in the model's hands rather than the
     * server's. This field is what lets the carve-out come out.
     *
     * Built from the SAME URN the `urn` field returns, so the two cannot
     * diverge. Ungated for the same reason `urn` is — it discloses nothing the
     * URN beside it does not.
     *
     * Nullable on BOTH arms, and neither is an error: no configured portal
     * origin means no link (see lib/portalUrl.ts — a link to the wrong host is
     * worse than none), and an App URN the fixed arity cannot take means no URN
     * to build one from.
     */
    portalUrl: async (
      worker: { appId: string; slug: string },
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string | null> => {
      const urn = await resolveWorkerUrnField(worker, ctx, info);
      return urn === null ? null : portalUrlForUrn(urn);
    },
    /**
     * #1024 — the repo affinity of this worker's ROLE, resolved so a client
     * binding a worker needs no second round-trip to `teamRoles`. The CLI's
     * mismatch warning fires at `session start` (hadron-cli#456), which already
     * has the worker in hand.
     *
     * Behind the worker read gate and masked on deny, like `memoryId` and
     * the holder — because `Session.worker` reaches a Worker through a WIDER
     * gate that admits any org member and survives a user leaving the App, so
     * an ungated field here would publish a team's repo list through any
     * historical session.
     *
     * Masking to `[]` rather than null is deliberate and costs nothing: empty
     * already means "no affinity, never warn" (the field's contract), so a
     * denied caller simply gets no warning — the safe direction for a signal
     * that must never become a refusal.
     *
     * UNPROVEN BY CONSTRUCTION, and kept anyway. `teamRoles` runs
     * `requireWorkerReadAccess` — the same predicate `maySeeWorkerInternals`
     * wraps — so today the inner call refuses first and deleting this line
     * leaves the suite green. That is a green mutation indicting the TEST, not
     * the guard (review:a-green-mutation-indicts-the-test): no input reaches
     * it, because the two gates are currently identical.
     *
     * It stays because it makes THIS field's audience explicit rather than
     * inherited. `teamRoles` is a roster read and widening it is plausible; if
     * it ever admits a broader caller, this field would silently widen with it
     * — through `Session.worker`, which is the leak path described above. The
     * day those predicates diverge, this line becomes load-bearing and a test
     * can reach it.
     *
     * Resolved through `loadAppRepoAffinity` — a direct, request-memoized read
     * of the role nodes, NOT the `teamRoles` query. Routing an internal lookup
     * through a public paged query cost three defects in one decision (PR
     * #1071 review, Codex): it truncated at 50 roles, it broke outright for an
     * App with several `roles:` branches, and it reloaded the roster once per
     * worker on a listing.
     *
     * A role with no definition, a worker with no role, and an unreadable
     * system memory all answer `[]` rather than erroring. A soft signal must
     * not be able to fail a read.
     */
    repos: async (
      worker: { appId: string; role: string | null },
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string[]> => {
      if (!worker.role) return [];
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return [];
      // LAZY import: resolvers.teamRole imports this module (withRoleWriteLock,
      // locateTeamAgent), so a static import would close the cycle. Same shape
      // as the teamChat locator below.
      const { loadAppRepoAffinity } = await import('../../../../team/api/graphql/schema/resolvers.teamRole.js');
      // Memoize only inside a QUERY. In a mutation the same request can write
      // the roles this answer derives from, and a request-scoped memo over
      // writable data is stale by construction — so a mutation pays the
      // re-read rather than risking its own stale answer.
      const affinity = await loadAppRepoAffinity(ctx, worker.appId, {
        memoize: info?.operation?.operation === 'query',
      });
      return affinity.get(worker.role.toLowerCase()) ?? [];
    },
    /** Working-state field — worker read gate, masked to null (see maySeeWorkerInternals). */
    signature: async (worker: { appId: string; signature: string }, _: unknown, ctx: Context) =>
      (await maySeeWorkerInternals(ctx, worker.appId)) ? worker.signature : null,
    trailer: async (worker: { appId: string; trailer: string }, _: unknown, ctx: Context) =>
      (await maySeeWorkerInternals(ctx, worker.appId)) ? worker.trailer : null,
    /** #2969: the lines as the served boot prompt fills them; the prompt's own gates (see renderWorkerLines). */
    renderedSignature: async (worker: RenderableWorker, _: unknown, ctx: Context) => (await renderWorkerLines(ctx, worker))?.signature ?? null,
    renderedTrailer: async (worker: RenderableWorker, _: unknown, ctx: Context) => (await renderWorkerLines(ctx, worker))?.trailer ?? null,
    /** #2048 S11c: current warnings of the stored signature and trailer, behind the same gate as the fields. */
    signatureLint: async (
      worker: { appId: string; slug?: string; signature: string; trailer: string },
      args: { first?: number | null; after?: string | null },
      ctx: Context,
    ) => {
      try {
        // The gate's own lookup can fault too: inside the boundary, so a fault is the advertised null, never a field error.
        if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
        const urn = worker.slug ? await resolveWorkerUrnField({ appId: worker.appId, slug: worker.slug }, ctx) : null;
        return pageLintWarnings(lintWorkerFields(worker, urn ? portalUrlForUrn(urn) : null), args);
      } catch (error) {
        console.error('[bootPromptLint] worker signature lint unavailable:', error instanceof Error ? error.message : error);
        return null;
      }
    },
    /**
     * #1050 — the holder, behind the worker read gate and masked to null on
     * deny (PR #1052 review, Codex P2).
     *
     * I first shipped these as ungated identity scalars, reasoning that the
     * Worker read gate already requires App participation. It does not always:
     * `Session.worker` reaches a Worker row through `sessionScopeFilter`, which
     * admits any org member AND leaves a self-attributed session readable after
     * its user has left the App — the #983 finding, which I cited in this same
     * file while making the same mistake in the opposite direction. A former
     * member could therefore read current staffing off a historical session.
     *
     * Who holds a name is working state, not identity: `name`, `role` and `urn`
     * describe the casting, while the holder describes who is working as it
     * right now.
     */
    heldByUserId: async (
      worker: { appId: string; heldByUserId: string | null },
      _: unknown,
      ctx: Context,
    ) => ((await maySeeWorkerInternals(ctx, worker.appId)) ? worker.heldByUserId : null),
    /**
     * Working-state field — worker read gate, masked to null (see heldByUserId).
     *
     * Also null whenever there is no holder, which the COLUMN alone does not
     * guarantee (PR #1052 review, Codex P2): the FK is ON DELETE SET NULL and
     * Postgres clears only `held_by_user_id`, so a hard-deleted user leaves
     * `held_at` behind. Both write paths in the platform (`releaseWorker`,
     * `deleteUserAccount`) clear the pair together, so this covers a raw
     * database delete rather than any operation — but the API invariant
     * "`heldAt` is null exactly when `heldByUserId` is" should hold because it
     * is enforced, not because every path remembered.
     *
     * Enforced HERE rather than as a CHECK constraint on purpose: a CHECK would
     * make the FK's own SET NULL violate it, turning a user deletion into an
     * error.
     */
    heldAt: async (
      worker: { appId: string; heldAt: Date | null; heldByUserId: string | null },
      _: unknown,
      ctx: Context,
    ) =>
      worker.heldByUserId && (await maySeeWorkerInternals(ctx, worker.appId))
        ? worker.heldAt
        : null,
    /**
     * #1726 — who this worker reports to. Staffing, like the hold: behind the
     * worker read gate and masked on deny (see heldByUserId), since
     * Session.worker reaches this type through a wider audience.
     */
    teamPlacement: async (worker: { appId: string; reportsToWorkerId?: string | null; explicitNoTeam?: boolean }, _: unknown, ctx: Context) =>
      (await maySeeWorkerInternals(ctx, worker.appId)) ? teamPlacement(worker) : null,
    reportsToWorkerId: async (
      worker: { appId: string; reportsToWorkerId?: string | null },
      _: unknown,
      ctx: Context,
    ) => ((await maySeeWorkerInternals(ctx, worker.appId)) ? (worker.reportsToWorkerId ?? null) : null),
    /** #1726 — the Worker this one reports to (same App, so the same gate), masked as reportsToWorkerId. */
    reportsTo: async (
      worker: { appId: string; reportsToWorkerId?: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      if (!worker.reportsToWorkerId || !(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      return ctx.db.worker.findUnique({ where: { id: worker.reportsToWorkerId } });
    },
    /**
     * #1726 — the worker reports to a RETIRED worker. Retirement clears the
     * retired worker's own reportsTo but leaves the workers reporting to it
     * alone, so a stale claim is flagged here instead of cleared silently.
     */
    reportsToRetired: async (
      worker: { appId: string; reportsToWorkerId?: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      if (!worker.reportsToWorkerId || !(await maySeeWorkerInternals(ctx, worker.appId))) return false;
      const to = await ctx.db.worker.findUnique({ where: { id: worker.reportsToWorkerId }, select: { retiredAt: true } });
      return !!to?.retiredAt;
    },
    /** Working-state field — worker read gate, masked to null (see maySeeWorkerInternals). */
    memoryId: async (
      worker: { appId: string; memoryId: string | null },
      _: unknown,
      ctx: Context,
    ) => ((await maySeeWorkerInternals(ctx, worker.appId)) ? worker.memoryId : null),
    /**
     * hadron-cli#487 — is a worker session open on this name RIGHT NOW.
     *
     * Nullable, and null means "not permitted to know" rather than "no". A
     * non-null `Boolean!` would have to answer `false` on deny, which states a
     * fact the resolver never computed — the #1084 P1 in miniature, where the
     * gate and the value described different things. Masked like every other
     * working-state field, because `Session.worker` reaches Worker rows through
     * a wider gate (#983).
     *
     * This is NOT availability. A name's availability is its HOLD
     * (`cor:agt:020:09`); liveness only says whether a session is open, which
     * is a question about your own worker. The two were conflated in the CLI
     * and that conflation IS hadron-cli#487.
     */
    hasLiveSession: async (
      worker: WorkerActivityParent,
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<boolean | null> => {
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      if (worker.__heldWorkerActivity) return worker.__heldWorkerActivity.hasLiveSession;
      const activity = await workerFieldActivity(ctx, worker, info);
      return activity.get(worker.id)?.hasLiveSession ?? false;
    },
    /**
     * #1707 (cor:agt:060:04) — the model family of this worker's binding: its
     * newest open session's family, kept while the session is quiet and
     * cleared when it ends. Null when unbound, when the binding reported none,
     * or when the caller may not see the worker's working state (the same gate
     * as hasLiveSession). A matching input, never authorization.
     */
    family: async (
      worker: WorkerActivityParent,
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string | null> => {
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      if (worker.__heldWorkerActivity) return worker.__heldWorkerActivity.bindingFamily;
      const activity = await workerFieldActivity(ctx, worker, info);
      return activity.get(worker.id)?.bindingFamily ?? null;
    },
    /** #2252 — the model its binding last reported (the newest open session's; same gate and fold as `family`). Self-declared; never authorization. */
    model: async (
      worker: WorkerActivityParent,
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string | null> => (await bindingModelOf(ctx, worker, info))?.bindingModel ?? null,
    /** Live advisory membership uses the same newest-open model and working-state gate as `model`. */
    modelGroups: async (
      worker: WorkerActivityParent,
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string[] | null> => {
      if (!await maySeeWorkerInternals(ctx, worker.appId)) return null;
      const activity = await bindingModelOf(ctx, worker, info);
      if (!activity?.bindingModel) return [];
      return matchingModelGroupNames(await loadAppModelGroups(ctx, worker.appId, info?.operation?.operation === 'query'), activity.bindingModel);
    },
    /** #2252 — when that model was self-reported; null when the session never reported one. */
    modelReportedAt: async (
      worker: WorkerActivityParent,
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<Date | null> => (await bindingModelOf(ctx, worker, info))?.modelReportedAt ?? null,
    /** #2252 / R189 — the coarse tier of `model` from the server's one mapping; null when unmapped. Advisory only. */
    tier: async (
      worker: WorkerActivityParent,
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<string | null> => tierOf((await bindingModelOf(ctx, worker, info))?.bindingModel),
    /**
     * #4291 (cor:agt:060:04, Proposed) — the worker's record of what its session last reported (family, model, effort),
     * kept when it unbinds. A working-state field on the same gate as `family`: null when the caller may not see the
     * worker's working state. Self-declared; never authorization.
     */
    lastUsed: async (
      worker: WorkerActivityParent & { lastUsedFamily?: string | null; lastUsedModel?: string | null; lastUsedEffort?: string | null },
      _: unknown,
      ctx: Context,
    ): Promise<WorkerRunRecord | null> => {
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      // A parent projected without the record's columns reads them here, never as an empty record.
      const row = worker.lastUsedFamily !== undefined
        ? worker
        : await ctx.db.worker.findUnique({ where: { id: worker.id }, select: { lastUsedFamily: true, lastUsedModel: true, lastUsedEffort: true } });
      return workerRunRecordOf(row ?? {});
    },
    /**
     * hadron-cli#487 — when this worker was last DRIVEN, across every session
     * it has ever had; null for a worker nobody has ever bound.
     *
     * That null is the whole point of the field: a worker cast and never driven
     * is a meaningfully different thing from one worked yesterday, and every
     * surface rendered them identically while a coordinator dispatched ten
     * issues into the second one thinking it was the first.
     *
     * Derived by the platform's shared derivation (`sessionActivityAt`), so an
     * "idle since" a human reads here agrees with the one the takeover prompt
     * shows and the one the reaper acts on. Masked on deny, as above.
     */
    lastActiveAt: async (
      worker: WorkerActivityParent,
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<Date | null> => {
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      if (worker.__heldWorkerActivity) return worker.__heldWorkerActivity.lastActiveAt;
      const activity = await workerFieldActivity(ctx, worker, info);
      return activity.get(worker.id)?.lastActiveAt ?? null;
    },
    /**
     * #2138 §3.4 (experimental) — whether this worker is checking its team
     * channel as expected (`deriveWorkerCheckStatus`). Masked on deny, on the
     * same gate as hasLiveSession: anyone who may read the App's roster.
     */
    checkStatus: async (
      worker: { id: string; appId: string },
      _: unknown,
      ctx: Context,
      info?: { operation?: { operation?: string } },
    ): Promise<WorkerCheckStatus | null> => {
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      const statuses = await loadAppWorkerCheckStatuses(ctx, worker.appId, {
        memoize: info?.operation?.operation === 'query',
      });
      return statuses.get(worker.id) ?? null;
    },
    /**
     * #2771 (proposed cor:agt:070:09) — the latest terminal report a host made for this worker. Working-state
     * internals: the same gate as checkStatus (cor:dmo:050:11), null to anyone else. The Prisma row carries the raw
     * JSON, so this resolver is what keeps it from a reader who fails the gate. Decides nothing.
     */
    terminal: async (worker: { appId: string; terminal?: unknown }, _: unknown, ctx: Context) => {
      if (!worker.terminal) return null;
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      return workerTerminalView(worker.terminal as StoredWorkerTerminal);
    },
    /**
     * The role-agent behind the casting — behind Query.agent's OWN read gate
     * (PUBLIC, else owner / org READER), masked to null on deny. The Worker
     * read gate is WIDER than the Agent's (App participants, App keys), and a
     * nested object hands the caller the Agent's field resolvers — systemMemoryId
     * included — which assume the outer query authorized them
     * (findings:broadening-read-gate-leaks-nested-objects, #552). The
     * installed-agent read grant cannot stand in for that gate either: Worker
     * rows survive uninstall, so "a Worker exists" does not imply the grant
     * still does (PR #978 review — codex P1 + Copilot).
     *
     * #1149: this IS the DETAILS tier (cor:dmo:050:11): whoever the Agent's own
     * visibility admits, judged per read and never cached, whatever path reached
     * the Worker. `requireReadableAgent` is that predicate, reused rather than
     * spelled out; only its not-found answer collapses to null, so a database
     * failure inside the membership lookup propagates.
     */
    agent: async (worker: { agentId: string }, _: unknown, ctx: Context) => {
      const agent = await ctx.db.agent.findUnique({ where: { id: worker.agentId } });
      try {
        await requireReadableAgent(ctx, agent, worker.agentId);
      } catch (e) {
        if (e instanceof AgentNotFoundError) return null;
        throw e;
      }
      return agent;
    },
    /**
     * The App whose staff this casting fills — behind Query.app's OWN read
     * gate (owner / org READER), masked to null on deny: an AppMember who is
     * not an org member can read the Worker but must not reach App.keys /
     * App.members through it (the same #552 class as `agent` above).
     * #1149: the Profile tier never widens this. Reached by naming one worker,
     * Worker.app still answers only whoever Query.app admits, and the paths
     * that returned it before (a session-nested Worker) are unchanged
     * (cor:dmo:050:11, Vera's reading in team chat #53179).
     */
    app: async (worker: { appId: string }, _: unknown, ctx: Context) => {
      const app = await ctx.db.app.findUnique({ where: { id: worker.appId } });
      if (!app || app.deletedAt) return null;
      try {
        // #2089: the App-specific read gate, so Worker.app agrees with Query.app
        // (org arms unchanged, plus a current owner-role member of a user-owned
        // App). The App's children keep their own per-field withholding.
        await requireAppRead(ctx, app);
      } catch {
        return null;
      }
      return app;
    },
    /**
     * The worker's boot prompt: the compiled boot prompt a bind of this worker
     * is served (cor:agt:040:07), with the platform variables filled. Null when
     * no prompt can be served.
     */
    prompt: async (
      worker: { id: string; appId: string; agentId: string; name: string; role: string | null; signature: string; trailer: string },
      _: unknown,
      ctx: Context,
    ) => (await composeWorkerPrompt(ctx, worker)).text,
    /**
     * #1029 — what a fresh binding inherits from the previous stint.
     *
     * Working-state field, so it sits behind the same worker read gate as
     * `prompt` / `memoryId` and masks to null on deny: it returns a node out of
     * the worker's working memory and a Session row, and a nested object hands
     * the caller that entity's field resolvers
     * (findings:broadening-read-gate-leaks-nested-objects, #552).
     *
     * "Previous session" is the most recent ENDED one, deliberately not the
     * most recent session outright: the session doing the reading is typically
     * this worker's newest and is still open, and a session that inherits its
     * own handoff is a loop, not continuity. Ordered by `endedAt` rather than
     * `startedAt` because with `force` two stints can overlap, and the one that
     * finished last is the one whose account is current.
     */
    continuity: async (
      worker: { appId: string; id: string; memoryId: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      if (!(await maySeeWorkerInternals(ctx, worker.appId))) return null;
      // SANITIZED projection, never the Session row (PR #1045 review, Codex
      // P1). The gate above is App PARTICIPATION; the session read gate
      // (`sessionScopeFilter`) needs ORG membership or self-attribution — so an
      // AppMember who is not an org member passes this field and would fail a
      // direct session read. Returning the object would hand them the previous
      // driver's transcriptPath, host, repo and summary through Session's own
      // field resolvers, which assume the outer query authorized them. Selected
      // narrowly so a later field on Session cannot silently join the payload.
      const previousSession = await ctx.db.session.findFirst({
        where: { workerId: worker.id, endedAt: { not: null }, deletedAt: null },
        orderBy: { endedAt: 'desc' as const },
        select: { id: true, endedAt: true, autoExpiredAt: true },
      });
      // No working memory means no sequence to have written to — which is a
      // real state (provisioning is best-effort at cast), not an error. The
      // status still reports honestly on the previous stint.
      // #1764 (Riana P1): a USER-owned working memory is read through its own gate (the owner, or the worker's holder),
      // not through App participation: a member of a user-owned App is a participant but not a reader of it. An
      // unreadable one is treated as having no handoff to show, so neither its content nor its existence is told.
      const handoffReadable = !worker.memoryId ? false : await (async () => {
        const mem = await ctx.db.memory.findUnique({ where: { id: worker.memoryId! }, select: { ownerUserId: true } });
        return mem?.ownerUserId == null || (await isMemoryReadableCached(ctx, worker.memoryId!));
      })();
      const handoffRow = worker.memoryId && handoffReadable
        ? await newestHandoff(ctx.db, worker.memoryId)
        : null;
      const status = continuityStatusOf({
        previousSessionId: previousSession?.id ?? null,
        handoffSessionId: handoffRow ? handoffSessionId(handoffRow.data) : null,
      });
      // Re-read through the node surface so the Node field resolvers see a full
      // row (and an encrypted memory decrypts through the same path every other
      // node read uses) rather than the projection newestHandoff selects.
      const handoff = handoffRow
        ? await ctx.db.node.findUnique({ where: { id: handoffRow.id } })
        : null;
      // #1054: the envelope's session id rides along (not in the SDL) for WorkerContinuity.handoffAuthor.
      return {
        status, handoff, previousSession,
        handoffWorkerId: worker.id,
        handoffEnvelopeSessionId: handoffRow ? handoffSessionId(handoffRow.data) : null,
      };
    },
  },
  WorkerContinuity: {
    /**
     * #1054 — who held the worker when the session that wrote the newest handoff ran.
     *
     * The handle is identity (hrn:node:hadronmemory.com:specs:cor:acl:070:01): visible to any
     * signed-in caller who reaches this field, which is already behind the worker read gate
     * (`continuity` masks to null on deny). Null `userHandle` only for an unknown or erased author:
     * a session with no user, a deleted session, or a soft-deleted user. Never an error.
     *
     * The envelope's session id is data any writer of the handoff node can set, so the session is
     * looked up ONLY among this worker's own sessions: a forged id can never name another worker's
     * driver. Selected narrowly (the user id), never the Session row (#552 / #983), and the user is
     * projected to its handle alone.
     */
    handoffAuthor: async (
      c: { handoff: unknown; handoffWorkerId?: string; handoffEnvelopeSessionId?: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      if (!c.handoff) return null;
      const sessionId = c.handoffEnvelopeSessionId ?? null;
      if (!sessionId || !c.handoffWorkerId) return { userHandle: null, sessionId: null };
      const session = await ctx.db.session.findFirst({
        where: { id: sessionId, workerId: c.handoffWorkerId, deletedAt: null },
        select: { id: true, userId: true },
      });
      const user = session?.userId
        ? await ctx.db.user.findFirst({ where: { id: session.userId, deletedAt: null }, select: { handle: true } })
        : null;
      // sessionId is returned only for a session found among this worker's own non-deleted sessions (same
      // sanitization as previousSession): an unverified envelope id is never echoed as fact.
      return { userHandle: user?.handle ?? null, sessionId: session?.id ?? null };
    },
  },
};
