import { refuseSeatFinishWithoutVerdict } from '../../../lib/agentTasks/seatVerdictGate.js';
import { TASK_END_CONDITIONS, endConditionName, endConditionFromName, endConditionUnmet, storedEndConditions, type StoredTaskEndCondition } from '../../../lib/agentTasks/endConditions.js';
import { unmetEndConditions } from './resolvers.prProtocol.js';
import { hasUnstorableJsonText } from '../../../lib/agentTasks/references.js';
import { effectiveWindows } from '../../../lib/agentTasks/stall.js';
import { appendAppActionEvent } from '../../../lib/agentTasks/events.js';
import { escapePrismaLikePattern } from '../../../../core/lib/literalLocPrefix.js';
import { requireAppActionCode } from '../../../../team/lib/actionRegister/appCode.js';
import { resolveActionAnswer } from '../../../../team/lib/actionRegister/answer.js';
import { runMayReadTeam } from '../../../lib/auth/runTeamRead.js';
import { retryOnSerializationFailure } from '../../../../../shared/lib/serializableRetry.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { finishFindings, countFindings, type TaskFinding } from '../../../lib/agentTasks/findings.js';
import { finishRoleTaskRefs } from '../../../lib/agentTasks/roleTaskRefs.js';
import { isDeepStrictEqual } from 'node:util';
import { lockTaskGraph, taskPriority, addTaskBlocker, removeTaskBlocker } from '../../../lib/agentTasks/blockers.js';
import { taskListDateTime } from '../../../lib/agentTasks/listDateTime.js';
// Agent tasks — #1705 (Task Management slice T1, epic #1704).
//
// A team App assigns its work as AgentTasks (cor:agt:050). Each task has one
// OWNER (who needs it done) and at most one ASSIGNEE (who carries it to its
// end, cor:agt:050:05); every state change appends an AgentTeamEvent in the
// same transaction (cor:agt:050:11). The platform never reads what the work is.
//
// WHO THE ACTOR IS. A request acts either as a WORKER or as a PERSON:
//   - a WORKER when the request's validated session binding names a Worker
//     (#1610 `currentActor()` — filled from the X-Hadron-Session header on
//     GraphQL, or from the MCP tool's `session` argument). Workers are App
//     participants through their session (Holger, team chat #7489): only a
//     participant can cast a worker or drive its session. That holds at bind
//     time, so the gate makes it hold on EVERY call: the worker belongs to
//     THIS App and is not retired, AND the credential may still drive it —
//     the shared `mayStillDriveWorkerApp` (#1540): current participation in a
//     live App (#1713 review, Rook P1-2: a session's userId is historical, so
//     a removed member's open worker session must stop authorizing).
//   - a PERSON otherwise: the credential's user, who must pass the shared
//     App-participation predicate (`isAppParticipant`, cor:acl:010:01).
// A pure App key is refused, with or without a worker binding. INTERIM until
// Holger rules cor:agt:050:21 (#1713 review, Rook P2-1): an App key validates
// ANY open session of its App, including one a person started on their
// worker, so admitting it would let any key holder act as any worker whose
// session id it has seen. A request that NAMED a session that did not
// validate is refused rather than silently acting as its human driver.
//
// EVERY WRITE RE-GATES INSIDE ITS TRANSACTION (#1713 review, Diego P2-A):
// `inTaskWriteTx` runs under `withAuthorizedTx`, taking SHARED authority
// anchors on the App (+ its org, or its owner) and the caller — the anchors
// removeAppMember / removeOrgMember / updateOrgMember / deleteApp take
// EXCLUSIVELY — plus FOR SHARE on the caller's AppMember row (self-service
// leaveApp deletes it unanchored) and the bound worker's row (retireWorker
// updates it). It then re-runs the actor gate and the App-lifecycle checks on
// the TRANSACTION client, and manager / party checks use that client too. A
// revocation or uninstall that commits first is seen; one that comes later
// waits for this write.
//
// FOR T6 (Rook P3-4): a task write grants no platform authority, so an
// assignment is only a record. Launch-on-assign changes that, because a launch
// is an effect with real authority. The launch path must re-gate at launch time
// (participation, holder, App live), not trust the assignment it was queued from.
//
// AUTHORIZATION (cor:agt:050:06–:09, plan §10, rulings on epic #1704):
//   create root     any App participant (050:06); the creator may name the
//                   owner at creation — any participating worker or person
//                   (050:01, Holger team chat #8183; #1757)
//   create child    the parent's assignee, who owns the child (050:07)
//   assign/cancel   the task's owner, or whoever manages the App (050:09, Proposed)
//   reassign        the task's owner (ruled, D-2026-10-07-004), or an App manager (Proposed)
//   all three, also a worker the task's owner reports to, up the chain (#1726, #7804)
//   start/progress/finish   the assignee only (050:08, Proposed)
//   read            the App's participants, workers included (050:21, Proposed)
// "Whoever manages the App" is cor:acl:010:01 as Holger ruled it on
// 2026-10-10 (team chat #7790, #1731; `managesApp`): the App's user-owner,
// owner-role AppMembers, org ADMIN/OWNER and platform admins. It replaced the
// strict reading of #1713 (Rook P1-1), whose self-grant risk #1714 closed:
// `joinApp` never hands out `owner`.
// #3323 (S4a of #2483, cor:dmo:050:12, replacing the #7508 interim): the
// App-manager arm admits a PERSON acting as themselves, and their held worker's
// session ONLY on a clear instruction the door passes on (`actorManagesApp`'s
// explicit `instructed` input; #3307's check, judged on the holder). Such an act
// is recorded as one `app.manager-act` event, so a worker's management acts are
// told apart from its own. With no instruction a worker never inherits its
// holder's management, and every door not wired for S4a passes none. A worker's
// own authority over others' tasks is still 050:09's `reportsTo` arm (Holger
// #7804; built with #1726), asked before the manager arm.
//
// CONCEALMENT: a task the caller cannot read — including one in another App,
// or a parent named across Apps — reads as TASK_NOT_FOUND (mutations) or null
// (queries), never Forbidden: no existence oracle over task ids (#1577 posture).
// An App the caller does not participate in reads exactly like an absent one:
// APP_NOT_FOUND (#1713 review, Rook P3-1; the resolvePilotApp posture).

import { normalizeFamily } from '../../../lib/agentTasks/family.js';
import {
  checkRunSettingsAgainst, restampAppliedRunSettings, RunSettingsError, stampAppliedRunSettings, taskRunSettingsOf, validateTaskRunSettings, type TaskRunSettings,
} from '../../../lib/agentTasks/runSettings.js';
import { GraphQLError } from 'graphql';
import { Prisma, type PrismaClient } from '../../../../../generated/prisma/index.js';
import { lockWakeBudget } from '../../../../team/lib/tickers/dueWakes.js';
import { tickBatch } from '../../../../team/api/graphql/schema/tickBatch.js';
import { type Context, isAppParticipant, withoutRequestCaches, pageArgs, pageEnvelope } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake, LIST_PAGE_MAX } from '../../../../../shared/api/graphql/listTake.js';
import { loadAppUrn } from '../../../../platform/api/graphql/schema/resolvers.helpers.app.js';
import { resolveAppRef } from '../../../../platform/lib/entityRef/appRef.js';
import { AppNotFoundError, WorkerNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { isAppRefResolutionFailure } from '../../../../platform/lib/auth/workerRead.js';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { getPortalBaseUrl } from '../../../../../shared/lib/portalUrl.js';
import { parseTaskHandle, composeTaskHandle, handleDepth, MAX_HANDLE_DEPTH, MAX_HANDLE_LENGTH, servedAgentTaskUrn } from '../../../lib/agentTasks/handle.js';
import { UrnParseError, UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';
import { composeAppEventUrn } from '../../../../platform/lib/entityRef/appEventRef.js';
import { ensureProjectZero, PROJECT_ZERO_HANDLE, rootTaskWhere } from '../../../lib/agentTasks/projectZero.js';
import { resolveWorkerRef as resolveWorkerRefId } from '../../../../platform/lib/entityRef/workerRef.js';
import { composeWorkerUrn } from '../../../../../shared/lib/entityRef/workerUrn.js';
import { resolveWorkerIdByName } from '../../../../platform/api/graphql/schema/resolvers.worker.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { managesApp } from '../../../../platform/lib/auth/appManagement.js';
import type { ActAdmission, ActInstruction } from '../../../../platform/lib/auth/instructedAct.js';
import { appendManagerInstructionEvent, PLATFORM_ACTOR, type ManagerAct, type ManagerActSubject } from '../../../lib/agentTasks/events.js';
import { lockCallerSession, readActInstruction, requireInstructedActKeepingRuns } from '../../../../platform/api/graphql/schema/resolvers.instruction.js';
import { lockAppReportsTo } from '../../../../platform/lib/workerReportsTo.js';
import { lockStopFence } from '../../../../team/lib/stopSignals/state.js';
import { refuseStoppedAssignee } from '../../../../team/lib/stopSignals/enforce.js';
import type { AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { mayStillDriveWorkerApp } from '../../../../platform/lib/ownWorkerSessions.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import { touchSessionIfLive } from '../../../../platform/lib/sessionActivity.js';
import { appKeyCaller, refuseSessionBound } from '../../../../platform/lib/appKeyScopes/scopes.js';
import { countListOrOne, keyHostId, recordedKeyCall } from '../../../../team/lib/hostOperations/hostKey.js';
import { launchForAssignment } from '../../../../team/lib/hostOperations/launch.js';
import { requestSessionEnd } from '../../../../team/lib/hostOperations/sessionEnd.js';
import { lockWorkersForAssignment } from '../../../../platform/lib/agentTasks/workerLock.js';
import { isWorkerResetting, requestContextResetSafely } from '../../../../team/lib/contextReset/contextReset.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import {
  appendTaskEvent,
  eventActor,
  TASK_EVENT_TYPES,
  TASK_EDIT_FIELDS,
  TASK_HAND_BACK_CODES,
  type TaskEditField,
  type TaskHandBackCode,
  type EventActor,
  type TaskEventPayload,
  type TaskParty,
} from '../../../lib/agentTasks/events.js';
import { loadAppModelGroups, matchAfterChange, matchTaskNow, matchTaskNowInTx } from '../../../lib/agentTasks/matcher.js';
import { normalizeModelGroupName } from '../../../lib/agentTasks/modelGroups.js';
import { checkAgainstTeamSchema, normalizeTaskProperties, propertiesFingerprint, type PropertiesFingerprint } from '../../../lib/agentTasks/properties.js';
import { assertNoReservedJsonKey } from '../../../../../shared/lib/jsonKeyReserved.js';
import { checkOutcomeInTeamSet } from '../../../lib/agentTasks/outcomeSet.js';
import { checkExternalIdText, normalizeExternalId, normalizeTaskReferences, referenceKind, storedTaskReferences, REFERENCE_KIND_TO_GQL, TaskReferenceError, TASK_EXTERNAL_ID_MAX, TASK_REFERENCE_TARGET_MAX, type TaskReference } from '../../../lib/agentTasks/references.js';
import { isUniqueViolationOn } from '../../../../auth/auth/userProvision.js';
import { emitTaskWarnings, readAssigneeFacts, type TaskWarningCode } from './resolvers.taskWarnings.js';
import type { GraphQLResolveInfo } from 'graphql';

// ── Limits ────────────────────────────────────────────────────────────────

export const TASK_TITLE_MAX = 500;
export const TASK_DESCRIPTION_MAX = 20_000;
export const TASK_SOURCE_MAX = 2_048;
export const TASK_SUMMARY_MAX = 20_000;
export const TASK_EVIDENCE_MAX = 2_048;
export const TASK_TAG_MAX = 64;
export const TASK_TAGS_MAX = 32;
export const TASK_REQUIREMENT_LIST_MAX = 32;
/** #2651 (cor:agt:050:29): the optional hand-back reason text. */
export const TASK_HAND_BACK_TEXT_MAX = 2_000;
/**
 * An outcome is a WORD (cor:agt:050:01: `succeeded`, `failed`, or a word the
 * team chooses) — and it is copied into the event stream, which must never
 * carry free text (050:11). So it is held to a token shape here.
 */
export const TASK_OUTCOME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TASK_TREE_MAX = 1_000;

const STATUSES = ['backlog', 'pending', 'started', 'finished', 'cancelled'] as const;
type TaskStatus = (typeof STATUSES)[number];
const ENDED: readonly string[] = ['finished', 'cancelled'];
const OPEN: TaskStatus[] = ['pending', 'started'];

/**
 * #1754 (cor:agt:050:02): a task enters as backlog or pending — every other
 * status is reached by a move, never at creation. A backlog task is parked: no
 * assignee (so never matched, never waited on, no alarms); assigning it or
 * making it ready moves it to pending.
 */
function normalizeCreateStatus(value: string | null | undefined): 'backlog' | 'pending' {
  if (value == null || value === '') return 'pending';
  const s = value.toLowerCase();
  if (s === 'backlog' || s === 'pending') return s;
  throw badInput('status at creation is PENDING (the default) or BACKLOG; every other status is reached by a move.');
}

// ── Errors ────────────────────────────────────────────────────────────────

export function taskError(code: string, message: string, ext: Record<string, unknown> = {}): GraphQLError {
  return new GraphQLError(message, { extensions: { code, ...ext } });
}
/**
 * #3863: TASK_NOT_ASSIGNEE for one request shape that looks identical from outside — a request that carried no worker
 * session (it acted as the person) versus one that acted as a worker who is not the assignee. The refusal now says which
 * the SERVER saw (`extensions.actor`: 'person' | 'worker'), which is the caller's own request and reveals nothing about
 * the task or its assignee. The code, the gate and the refuse-before-write order are unchanged (cor:agt:050:08).
 */
export function notAssignee(actor: TaskActor, message: string, ext: Record<string, unknown> = {}): GraphQLError {
  const note = actor.kind === 'worker'
    ? ' This request acted as a worker session.'
    : ' This request acted as a person: it carried no worker session, and a worker\'s task is acted on only with that worker\'s session.';
  return taskError('TASK_NOT_ASSIGNEE', message + note, { ...ext, actor: actor.kind === 'worker' ? 'worker' : 'person' });
}
// #5168: the miss names no task, so `taskId` would only relay the caller's own ref; it is left off.
const notFound = (_taskRef: string): GraphQLError =>
  taskError('TASK_NOT_FOUND', 'Task not found.');
/** The refusal for a task that does not exist or that the caller may not read, for a door outside `mutateTask`. */
export const taskNotFound = notFound;
/** #2664: the longest `text` filter, after trimming. */
const TASK_TEXT_FILTER_MAX = 200;
const badInput = (message: string): GraphQLError => taskError('BAD_USER_INPUT', message);
/** #6207: a waiting mark's reason, trimmed (chk_agent_tasks_waiting_mark). */
const TASK_WAITING_REASON_MAX = 2000;
/** #6207: the task's waiting mark is set and its end has not passed (the evaluator's reading, stall.ts `waitingEndedAt`). */
const waitingInEffect = (t: Pick<TaskRow, 'waitingReason' | 'waitingUntil'>): boolean =>
  t.waitingReason != null && t.waitingUntil != null && t.waitingUntil.getTime() > Date.now();
/**
 * #4291 (cor:agt:050:01, Proposed): a task's run settings refused by their shape or against the task's own requirements.
 * One code, with the closed `reason` (src/lib/agentTasks/runSettings.ts RUN_SETTINGS_REFUSALS); the refusal depends only
 * on the caller's own input, and nothing is written.
 */
function runSettingsChecked<T>(check: () => T): T {
  try {
    return check();
  } catch (e) {
    if (e instanceof RunSettingsError) throw taskError('TASK_RUN_SETTINGS_INVALID', e.message, { reason: e.reason });
    throw e;
  }
}
/** The start's last step, in its transaction: stamp the settings the run uses (#4291) and return the row as it now is. */
async function startedWithAppliedSettings(tx: Prisma.TransactionClient, taskId: string): Promise<TaskRow> {
  await stampAppliedRunSettings(tx, taskId);
  return tx.agentTask.findUniqueOrThrow({ where: { id: taskId } });
}
const forbidden = (message = 'You are not a participant of this App.'): GraphQLError =>
  taskError('FORBIDDEN', message);

// ── Rows ──────────────────────────────────────────────────────────────────

const APP_SELECT = {
  id: true, name: true, urn: true, organizationId: true, ownerUserId: true,
  uninstalledAt: true, deletedAt: true,
} as const;
export type TaskApp = Prisma.AppGetPayload<{ select: typeof APP_SELECT }>;
export type TaskRow = Omit<Prisma.AgentTaskGetPayload<Record<string, never>>, 'resultFindings'> & { resultFindings?: Prisma.JsonValue | null };

/**
 * #3323 (S4a of #2483, hrn:node:hadronmemory.com:specs:cor:dmo:050:12): the instruction a wired door was called with,
 * and what the App-manager arm made of it in the current attempt. `admitted` is set only when #3307's check admitted
 * the caller's held worker on its holder's right; the door records that act, after every refusal.
 */
export type ManagerInstruction = { claim: ActInstruction; admitted: Extract<ActAdmission, { kind: 'instructed-worker' }> | null };

/**
 * Who is acting on a task: a worker through its session, or a person as themselves. `instructed` is attached only by
 * a door wired for #3323 ({@link withInstruction}); every other caller resolves an actor without one.
 */
export type TaskActor =
  | { kind: 'worker'; workerId: string; agentId: string | null; userId: string | null; instructed?: ManagerInstruction }
  | { kind: 'user'; userId: string; instructed?: ManagerInstruction };

/** #3323: the actor a wired door acts as, carrying the instruction it was called with (none: the actor unchanged). */
export function withInstruction<A extends TaskActor>(actor: A, claim: ActInstruction | null | undefined): A {
  return claim == null ? actor : { ...actor, instructed: { claim, admitted: null } };
}

/**
 * #3323: one ids-only `app.manager-act` record for an act the instructed App-manager arm admitted (cor:agt:050:11).
 * Called by the door in the act's own transaction, after every refusal and only when the act changed something; a
 * person, and a worker admitted on another arm (owner, reportsTo, assignee, itself, the alarm chain), record nothing.
 */
export async function recordInstructedManagerAct(
  tx: Prisma.TransactionClient, appId: string, actor: TaskActor, act: ManagerAct,
  subject: ManagerActSubject = {},
): Promise<void> {
  const admission = actor.instructed?.admitted;
  if (admission) await appendManagerInstructionEvent(tx, { appId, admission, act, subject });
}

/**
 * #1756 (cor:agt:050:06): a headless run of the App creating a root task. Not a `TaskActor`: a run is never an
 * owner, an assignee or a participant, so no read or transition path ever sees one. It exists for the one write it
 * is allowed, and `inTaskWriteTx` re-gates it under the App's anchors like any other creator.
 */
export type RunCreator = { kind: 'run'; runId: string };

/**
 * #3132 (cor:agt:050:23, :120:03): the App's own key claiming an outside item, its ONE task write. Like `RunCreator`
 * it is not a `TaskActor`, so no read, transition or assignment path ever sees it; only the claim constructs it.
 * `inTaskWriteTx` re-runs the key read gate (`keyMayReadApp`) under the App's shared anchors, so a revocation or an
 * App or org deletion either committed first (refused, nothing written) or waits for the claim.
 */
export type KeyCreator = { kind: 'appKey'; appKeyId: string };

/** The run is this App's, and still running, judged under the write's locks (a finished run creates nothing). */
async function requireRunLive(txCtx: Context, app: TaskApp, runId: string): Promise<void> {
  if (app.deletedAt) throw new TaskGateRefused();
  const rows = await txCtx.db.$queryRaw<Array<{ app_id: string; status: string }>>`
    SELECT app_id, status::text AS status FROM app_runs WHERE id = ${runId} FOR SHARE`;
  if (rows.length !== 1 || rows[0]!.app_id !== app.id || rows[0]!.status !== 'RUNNING') throw new TaskGateRefused();
}

// ── The access gate ───────────────────────────────────────────────────────

/**
 * The actor for this request in `app`, or null when the caller is not a
 * participant. ONE computation for every read and write surface, built on the
 * shared participation predicate rather than a per-resolver gate.
 */
export async function resolveTaskActor(ctx: Context, app: TaskApp): Promise<TaskActor | null> {
  if (app.deletedAt) return null;
  const bound = currentActor();
  if (bound.workerId) {
    // INTERIM until cor:agt:050:21 is ruled (Rook P2-1): no App key acts as a
    // worker, even through a validated session of its own App.
    if (!ctx.userId) return null;
    const worker = await ctx.db.worker.findUnique({
      where: { id: bound.workerId },
      select: { appId: true, retiredAt: true },
    });
    if (!worker || worker.appId !== app.id || worker.retiredAt) return null;
    // The credential must STILL be able to drive this App's workers (Rook P1-2).
    if (!(await mayStillDriveWorkerApp(ctx, app.id))) return null;
    return { kind: 'worker', workerId: bound.workerId, agentId: bound.agentId, userId: ctx.userId };
  }
  if (!ctx.userId) return null;
  if (!(await isAppParticipant(ctx, app))) return null;
  return { kind: 'user', userId: ctx.userId };
}

/**
 * The write-side preconditions every task mutation shares, after the actor resolved. `allowUninstalled` (#4167,
 * hrn:node:hadronmemory.com:specs:cor:acl:140:05, Holger 2026-11-14) is ONLY the revoke door: whoever manages the
 * App may end its grants also while the App is uninstalled (not deleted), so that door names the exception —
 * impersonation and a refused binding still refuse, and every other caller keeps the uninstalled refusal.
 */
export function requireWritable(ctx: Context, app: TaskApp, options: { allowUninstalled?: boolean } = {}): void {
  if (ctx.impersonation) throw forbidden('Impersonation sessions are read-only.');
  if (ctx.sessionBindingRefused) {
    throw taskError(
      'SESSION_NOT_BOUND',
      'The session this request names is not one of your open sessions (it may have ended). ' +
        'Nothing was written. Bind a live session, or send no session to act as yourself.',
    );
  }
  if (app.uninstalledAt && !options.allowUninstalled) throw taskError('APP_UNINSTALLED', 'This App is uninstalled; its tasks are read-only.');
}

export async function loadApp(ctx: Context, appId: string): Promise<TaskApp | null> {
  return ctx.db.app.findUnique({ where: { id: appId }, select: APP_SELECT });
}

// #5168: the refusal never relays the caller's ref (it is their own text, possibly a pasted secret).
const appNotFound = (_appRef: string): GraphQLError => taskError('APP_NOT_FOUND', 'App not found.');

/**
 * Resolve an App ref the caller participates in. An App that does not exist
 * and one the caller may not read answer the SAME refusal (Rook P3-1).
 */
export async function resolveParticipatedApp(ctx: Context, appRef: string): Promise<{ app: TaskApp; actor: TaskActor }> {
  let appId: string;
  try {
    ({ id: appId } = await resolveAppRef(ctx.db, appRef));
  } catch (e) {
    if (isAppRefResolutionFailure(e)) throw appNotFound(appRef);
    throw e;
  }
  const app = await loadApp(ctx, appId);
  if (!app) throw appNotFound(appRef);
  const actor = await resolveTaskActor(ctx, app);
  if (!actor) throw appNotFound(appRef);
  return { app, actor };
}

/**
 * cor:agt:050:21 (#1755): a pure App key reads the tasks and events of its OWN
 * App, and nothing else. READ-ONLY by construction: it yields no `TaskActor`,
 * so every write path (which needs one) still refuses it, and it never acts as a
 * worker. A foreign, deleted or revoked-key App answers like a missing one; only
 * then is a session refused, so a key learns nothing about an App not its own.
 * Judged on `ctx.db`, which for a key's read is the read's own transaction.
 */
async function keyMayReadApp(ctx: Context, app: TaskApp): Promise<boolean> {
  const key = appKeyCaller(ctx);
  if (!key || app.deletedAt || app.id !== key.appId) return false;
  const live = await ctx.db.appKey.findFirst({
    where: { id: key.appKeyId, appId: app.id, revokedAt: null },
    select: { id: true },
  });
  if (!live) return false;
  if (app.organizationId) {
    const org = await ctx.db.organization.findFirst({ where: { id: app.organizationId, deletedAt: null }, select: { id: true } });
    if (!org) return false;
  }
  // A key never narrows or widens its read through a session (Holger #8097).
  refuseSessionBound(ctx);
  if (currentActor().workerId) {
    throw taskError('APP_KEY_SESSION_BOUND', 'An App key does not act as a worker. Send no session.');
  }
  return true;
}

export { runMayReadTeam };

/** The callback projection stays under shared authority anchors in one coherent view; later GraphQL fields re-gate separately. */
export async function inRunTeamReadTx<T>(
  ctx: Context, appId: string, onGone: () => T, body: (c: Context, app: TaskApp) => Promise<T>,
  /**
   * #6014: run as the first statement of the transaction, before it waits on the App's authority anchors (as
   * `withReadableApp`'s `beforeAnchors`, #5045). The budgeted run reads (`withRosterAppRead`'s run arm,
   * `hadron_team_snapshot`) pass `applyTeamReadStatementBudget` here, so the budget also bounds the anchor wait: Prisma's
   * interactive timeout does not cancel an in-flight lock statement. Unset changes nothing.
   */
  beforeAnchors?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<T> {
  return retryOnSerializationFailure(() => inAnchoredAppTx(ctx, appId, onGone, async (c, app) => await runMayReadTeam(c, app) ? body(c, app) : onGone(), true, undefined, beforeAnchors));
}

/**
 * A key's whole read in ONE transaction that holds the App's authority anchors
 * SHARED: whoever revokes the key or deletes the App takes them exclusively, so
 * either the revocation committed first and the key is refused here, or it waits
 * for this read. The App and the key are re-read after the lock. `onGone` runs
 * (and its refusal propagates) when the key may not read.
 */
async function inKeyReadTx<T>(
  ctx: Context,
  appId: string,
  onGone: () => T,
  body: (txCtx: Context, app: TaskApp) => Promise<T>,
  timeoutMs?: number,
  /** #4224: one repeatable-read snapshot for the whole read (see `withReadableApp`'s `coherent`). */
  coherent = false,
  /** #5045: run first in the transaction, before the anchors (see `withReadableApp`'s `beforeAnchors`). */
  beforeAnchors?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<T> {
  const run = () => inAnchoredAppTx(ctx, appId, onGone, async (txCtx, app) => ((await keyMayReadApp(txCtx, app)) ? body(txCtx, app) : onGone()), coherent, timeoutMs, beforeAnchors);
  return coherent ? retryOnSerializationFailure(run) : run();
}

/** One transaction holding the App's authority anchors SHARED, with the App re-read after the lock (see `inKeyReadTx`). */
async function inAnchoredAppTx<T>(
  ctx: Context,
  appId: string,
  onGone: () => T,
  body: (txCtx: Context, app: TaskApp) => Promise<T>,
  coherentRunRead = false,
  timeoutMs?: number,
  beforeAnchors?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<T> {
  const head = await loadApp(ctx, appId);
  if (!head) return onGone();
  return ctx.db.$transaction(async (tx) => {
    if (beforeAnchors) await beforeAnchors(tx);
    await lockAuthorityAnchors(tx, [
      { kind: 'app', id: head.id },
      ...(head.organizationId ? [{ kind: 'org' as const, id: head.organizationId }] : []),
      ...(head.ownerUserId ? [{ kind: 'user' as const, id: head.ownerUserId }] : []),
    ], 'shared');
    if (coherentRunRead) {
      // A repeatable-read snapshot may predate an advisory-lock wait. Locking owner rows first
      // detects a committed revocation with 40001, then the outer bounded retry re-gates afresh.
      if (head.organizationId) await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${head.organizationId} FOR SHARE`;
      if (head.ownerUserId) await tx.$queryRaw`SELECT id FROM users WHERE id = ${head.ownerUserId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${head.id} FOR SHARE`;
      // #4224: a key's own rows too, so a key or scope revoked while we waited is a 40001 (and a fresh gate), never
      // a stale admission from the snapshot. A newly granted scope is an insert the snapshot misses: that only refuses.
      const key = appKeyCaller(ctx);
      if (key) {
        await tx.$queryRaw`SELECT id FROM app_keys WHERE id = ${key.appKeyId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM app_key_scopes WHERE app_key_id = ${key.appKeyId} ORDER BY id FOR SHARE`;
      }
    }
    const txCtx = withoutRequestCaches(ctx, tx);
    const app = await loadApp(txCtx, appId);
    // Ownership moved while we waited for the anchors: the locks we hold are the wrong ones, so answer as missing.
    if (!app || app.organizationId !== head.organizationId || app.ownerUserId !== head.ownerUserId) return onGone();
    return body(txCtx, app);
  }, coherentRunRead
    ? { timeout: 20_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
    : timeoutMs !== undefined ? { timeout: timeoutMs } : undefined);
}

/**
 * #2931 (V6, Holger 2026-10-31; cor:agt:070:04, cor:agt:080:18, :22) — the host this caller reads an App's tickers
 * as: the App's OWN key holding a live `host:operate` scope, or null. Judged on `ctx.db`, which is the read's own
 * transaction under the App's shared anchors, so a scope or key revoked while the read waited is seen.
 *
 * ORDER, so that every caller this does not admit gets exactly today's answer (APP_NOT_FOUND / null):
 * own App, App and org live, then the scope (`keyHostId`: a live scope on an unrevoked key of an installed App),
 * and ONLY THEN the session refusal. A session-bound key without the scope still reads "not found"; a host key
 * learns only that it carries a session. Unlike `keyMayReadApp`, an unscoped own-App key is NOT admitted, and no
 * worker set is derived for a key without a host: such a key is refused, never given an "unregistered" set.
 * READ-ONLY by construction: it yields no `TaskActor`, so every write still refuses the key.
 */
async function hostKeyTickerReader(ctx: Context, app: TaskApp): Promise<string | null> {
  const key = appKeyCaller(ctx);
  if (!key || app.deletedAt || app.id !== key.appId) return null;
  if (app.organizationId) {
    const org = await ctx.db.organization.findFirst({ where: { id: app.organizationId, deletedAt: null }, select: { id: true } });
    if (!org) return null;
  }
  const hostId = await keyHostId(ctx.db, key);
  if (!hostId) return null;
  refuseSessionBound(ctx);
  if (currentActor().workerId) throw taskError('APP_KEY_SESSION_BOUND', 'A host key does not act as a worker. Send no session.');
  return hostId;
}

/**
 * #2931 — a host key's ticker read of App `appId`, in one transaction under the App's shared anchors: `body` runs
 * with the host the key operates as, re-judged after the lock; `onGone` answers (or throws) for anyone else.
 */
export async function inHostKeyTickerReadTx<T>(
  ctx: Context,
  appId: string,
  onGone: () => T,
  body: (txCtx: Context, app: TaskApp, hostId: string) => Promise<T>,
): Promise<T> {
  return inAnchoredAppTx(ctx, appId, onGone, async (txCtx, app) => {
    const hostId = await hostKeyTickerReader(txCtx, app);
    return hostId ? body(txCtx, app, hostId) : onGone();
  });
}

/** #2931 — `inHostKeyTickerReadTx` by App ref: another App's ref, or one that resolves to nothing, is APP_NOT_FOUND as today. */
export async function withHostKeyTickerApp<T>(
  ctx: Context,
  appRef: string,
  body: (txCtx: Context, app: TaskApp, hostId: string) => Promise<T>,
): Promise<T> {
  const key = appKeyCaller(ctx);
  let appId: string;
  try {
    ({ id: appId } = await resolveAppRef(ctx.db, appRef));
  } catch (e) {
    if (isAppRefResolutionFailure(e)) throw appNotFound(appRef);
    throw e;
  }
  if (!key || appId !== key.appId) throw appNotFound(appRef);
  return inHostKeyTickerReadTx(ctx, appId, () => { throw appNotFound(appRef); }, body);
}

/**
 * Shared participant/key read. Only roster/task callers opt into the separate USERLESS run arm (#2925).
 * Xanthos #70403: a user-backed run keeps its existing person arm, actor and non-task management behavior.
 */
export async function withReadableApp<T>(
  ctx: Context, appRef: string, body: (c: Context, app: TaskApp) => Promise<T>, allowRun = false,
  /** #3884 — the key arm's transaction cap in ms, for a read whose bounded work can outlast Prisma's 5 s default. Unset keeps the default. */
  keyTxTimeoutMs?: number,
  /**
   * #4224 — run `body` on ONE repeatable-read snapshot, for a read that composes several facts into one answer (a
   * verdict no single instant justified is worse than a stale one). A participant's body runs in its own
   * repeatable-read transaction; a key's runs in the anchored coherent transaction the run read uses, with the key's
   * own rows locked too. Either retries a serialization failure with a fresh gate. Not for the run arm.
   */
  opts: {
    coherent?: boolean;
    /**
     * #5045 (#5932 BLIND F1), #6014: the KEY arm and the RUN arm — run as the first statement of the arm's anchored
     * transaction, before it waits on the App's authority anchors, so a transaction-local statement budget covers that
     * wait too (Prisma's interactive timeout does not cancel an in-flight lock statement). The person arm takes no
     * anchors and ignores it. Unset (every caller but teamHealth's key arm and `withRosterAppRead`'s run arm) changes
     * nothing.
     */
    beforeAnchors?: (tx: Prisma.TransactionClient) => Promise<void>;
    /**
     * #5988 (cor:agt:070:07, the `HostKeyUse.count` SDL description): the KEY arm only — how many rows `body`'s answer
     * carried, for the host-key use record. Unset is {@link countListOrOne} (a list its length, one object 1, absent 0);
     * a door whose answer is a page or holds several lists MUST pass its own, because only the door knows its rows.
     */
    countOf?: (answer: T) => number;
  } = {},
): Promise<T> {
  if (isRunPrincipal(ctx) && !ctx.userId && allowRun) {
    let id: string;
    try { ({ id } = await resolveAppRef(ctx.db, appRef)); } catch (e) { if (isAppRefResolutionFailure(e)) throw appNotFound(appRef); throw e; }
    if (id !== ctx.appId) throw appNotFound(appRef);
    return inRunTeamReadTx(ctx, id, () => { throw appNotFound(appRef); }, body, opts.beforeAnchors);
  }
  const key = appKeyCaller(ctx);
  if (!key) {
    const { app } = await resolveParticipatedApp(ctx, appRef);
    if (!opts.coherent) return body(ctx, app);
    return retryOnSerializationFailure(() => ctx.db.$transaction(
      (tx) => body(withoutRequestCaches(ctx, tx), app),
      { timeout: 20_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    ));
  }
  // #5810 (cor:agt:070:07): a host key's read is a use, admitted or refused, recorded apart from this transaction.
  return recordedKeyCall(ctx.db as PrismaClient, key, 'read', async () => {
    let appId: string;
    try {
      ({ id: appId } = await resolveAppRef(ctx.db, appRef));
    } catch (e) {
      if (isAppRefResolutionFailure(e)) throw appNotFound(appRef);
      throw e;
    }
    if (appId !== key.appId) throw appNotFound(appRef);
    return inKeyReadTx(ctx, appId, () => { throw appNotFound(appRef); }, body, keyTxTimeoutMs, opts.coherent === true, opts.beforeAnchors);
  }, opts.countOf ?? countListOrOne);
}

/**
 * #1708 — may this caller read the App's tasks and events (cor:agt:050:21)? The arms of `withReadableApp`,
 * as a boolean: a participant (a person, or a worker session whose credential may still drive the App), or
 * the App's own live key. App-wide: whoever reads one of the App's tasks reads them all.
 */
export async function mayReadAppTasks(ctx: Context, appId: string): Promise<boolean> {
  const app = await loadApp(ctx, appId);
  if (!app || app.deletedAt) return false;
  if (isRunPrincipal(ctx) && !ctx.userId) return runMayReadTeam(ctx, app);
  if (appKeyCaller(ctx)) return keyMayReadApp(ctx, app);
  return (await resolveTaskActor(ctx, app)) !== null;
}

/** The Apps a person belongs to for tasks: those where the shared participation predicate admits them. Read in pages of this size. */
const HANDLE_APP_CAP = 200;
async function participatedAppIds(ctx: Context): Promise<string[]> {
  if (!ctx.userId) return [];
  const [memberships, orgs] = await Promise.all([
    ctx.db.appMember.findMany({ where: { userId: ctx.userId }, select: { appId: true } }),
    ctx.db.orgMember.findMany({ where: { userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP }, select: { organizationId: true } }),
  ]);
  const where: Prisma.AppWhereInput = {
    deletedAt: null,
    OR: [
      { ownerUserId: ctx.userId },
      { id: { in: memberships.map((m) => m.appId) } },
      { organizationId: { in: orgs.map((o) => o.organizationId) } },
    ],
  };
  // Pages of HANDLE_APP_CAP by id until a second admitted App is found or the candidates run out: the refusal below
  // needs only to know the count exceeds one, so a later page can never be skipped into a wrong single answer.
  const admitted: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await ctx.db.app.findMany({
      where: cursor ? { AND: [where, { id: { gt: cursor } }] } : where,
      select: APP_SELECT,
      orderBy: { id: 'asc' },
      take: HANDLE_APP_CAP,
    });
    for (const app of page) {
      if (await resolveTaskActor(ctx, app)) admitted.push(app.id);
      if (admitted.length > 1) return admitted;
    }
    if (page.length < HANDLE_APP_CAP) return admitted;
    cursor = page[page.length - 1]!.id;
  }
}

/** The ONE App a BARE handle means for this caller: a key's own App, a worker session's App, else the one App a person belongs to. */
async function bareHandleApp(ctx: Context, ref: string): Promise<string | null> {
  if (isRunPrincipal(ctx) && !ctx.userId) return ctx.appId ?? null;
  const key = appKeyCaller(ctx);
  if (key) return key.appId;
  const bound = currentActor();
  if (bound.workerId) {
    const worker = await ctx.db.worker.findUnique({ where: { id: bound.workerId }, select: { appId: true } });
    return worker?.appId ?? null;
  }
  const apps = await participatedAppIds(ctx);
  if (apps.length > 1) {
    // Decided by HOW MANY Apps the caller belongs to and nothing else: never by whether any task has this number
    // (otherwise the refusal would say where a task exists).
    throw taskError('TASK_HANDLE_QUALIFY',
      'You belong to more than one App, so a bare handle is ambiguous. Qualify it: hrn:agenttask:<app-urn>:at<number>.', { taskId: ref });
  }
  return apps[0] ?? null;
}

/**
 * #2553: a task reference to the canonical task id — or null when it names nothing. An id passes through; a handle
 * (bare, or qualified by the App's URN) is looked up by (App, number). It decides NOTHING about access: every
 * caller still runs the existing readable-task gate on the id, so a handle for a task the caller may not read, in
 * an App they cannot read, or for no task at all all end as the same not-found answer an unknown id gets.
 * `inApp` fixes the App when the surface already names one (a list filter), which a qualified handle must match.
 */
export async function resolveTaskRef(ctx: Context, ref: unknown, inApp?: string): Promise<string | null> {
  if (typeof ref !== 'string') return null;
  if (isId(ref)) return ref;
  const handle = parseTaskHandle(ref);
  if (!handle) return null;
  let appId: string | null;
  if (handle.appUrn) {
    try {
      appId = (await resolveAppRef(ctx.db, handle.appUrn)).id;
    } catch (e) {
      if (isAppRefResolutionFailure(e)) return null;
      throw e;
    }
    if (inApp && appId !== inApp) return null;
  } else {
    appId = inApp ?? (await bareHandleApp(ctx, ref));
  }
  if (!appId) return null;
  const row = await ctx.db.agentTask.findUnique({ where: { appId_handle: { appId, handle: handle.handle } }, select: { id: true } });
  return row?.id ?? null;
}

/** Load a task the caller may read, with its App and the actor — or null (concealed as missing). */
async function loadReadableTask(
  ctx: Context,
  taskRef: string,
): Promise<{ task: TaskRow; app: TaskApp; actor: TaskActor } | null> {
  const taskId = await resolveTaskRef(ctx, taskRef);
  if (!taskId) return null;
  const task = await ctx.db.agentTask.findUnique({ where: { id: taskId } });
  if (!task) return null;
  const app = await loadApp(ctx, task.appId);
  if (!app) return null;
  const actor = await resolveTaskActor(ctx, app);
  if (!actor) return null;
  return { task, app, actor };
}

/** A task the caller may READ, with its App: a participant, or the App's own key (#1755). Null when missing or unreadable. */
export async function withReadableTask<T>(
  ctx: Context,
  taskRef: string,
  body: (c: Context, r: { task: TaskRow; app: TaskApp }) => Promise<T>,
  allowRun = false,
  /** #5988: the key arm's count of the rows the answer carried (see `withReadableApp`'s `opts.countOf`); unset is {@link countListOrOne}. */
  countOf: (answer: T | null) => number = countListOrOne,
): Promise<T | null> {
  if (isRunPrincipal(ctx) && !ctx.userId) {
    if (!allowRun || !ctx.appId) return null;
    const taskId = await resolveTaskRef(ctx, taskRef, ctx.appId);
    if (!taskId) return null;
    return inRunTeamReadTx<T | null>(ctx, ctx.appId, () => null, async (c, app) => {
      const task = await c.db.agentTask.findFirst({ where: { id: taskId, appId: app.id } });
      return task ? body(c, { task, app }) : null;
    });
  }
  const key = appKeyCaller(ctx);
  if (!key) {
    const readable = await loadReadableTask(ctx, taskRef);
    return readable ? body(ctx, readable) : null;
  }
  // #5810 (cor:agt:070:07): a host key's task read is a use, an answer of "no such task" included (count 0).
  return recordedKeyCall<T | null>(ctx.db as PrismaClient, key, 'read', async () => {
    const taskId = await resolveTaskRef(ctx, taskRef);
    if (!taskId) return null;
    const head = await ctx.db.agentTask.findUnique({ where: { id: taskId }, select: { appId: true } });
    if (!head || head.appId !== key.appId) return null;
    return inKeyReadTx<T | null>(ctx, head.appId, () => null, async (txCtx, app) => {
      const task = await txCtx.db.agentTask.findUnique({ where: { id: taskId } });
      return task && task.appId === app.id ? body(txCtx, { task, app }) : null;
    });
  }, countOf);
}

/** Is the actor this party? A person never matches a worker party, nor the reverse. */
function actorIs(actor: TaskActor, workerId: string | null, userId: string | null): boolean {
  if (actor.kind === 'worker') return workerId !== null && workerId === actor.workerId;
  return workerId === null && userId !== null && userId === actor.userId;
}
const isOwner = (actor: TaskActor, t: Pick<TaskRow, 'ownerWorkerId' | 'ownerUserId'>): boolean => actorIs(actor, t.ownerWorkerId, t.ownerUserId);
export const isAssignee = (actor: TaskActor, t: Pick<TaskRow, 'assigneeWorkerId' | 'assigneeUserId'>): boolean =>
  actorIs(actor, t.assigneeWorkerId, t.assigneeUserId);

/** The App-manager arm's own refusal inside #3307's check; the door answers with its own refusal. */
class ManagerArmRefused extends Error {}

/**
 * Whoever manages the App — cor:acl:010:01 as Holger ruled it on 2026-10-10 (`managesApp`, #1731). Called with the
 * transaction context, so it reads committed state under the write's anchors, with platform roles re-read.
 *
 * #3323 (S4a of #2483, hrn:node:hadronmemory.com:specs:cor:dmo:050:12): a worker's session acts with its holder's
 * manager right ONLY when the door passes the instruction it was called with (`instructed`, an explicit input). With
 * none, a worker actor is refused exactly as before: every caller not wired for S4a (the grant and key-scope doors,
 * the stop-signal, ticker, settings, host and wake doors until #3321) passes none, so widening this helper widens no
 * door no slice has re-read. With one, #3307's shared check decides on the live transaction (the caller's session row
 * fenced first): the request user holds the worker, the session is hand-started in this App, the claim is valid, and
 * `managesApp` holds for that holder. An admitted worker is noted in `instructed.admitted` for the door's record.
 * A person with an instruction is judged by the same check (a present claim is validated), and records nothing.
 */
export async function actorManagesApp(ctx: Context, app: TaskApp, actor: TaskActor, instructed?: ManagerInstruction): Promise<boolean> {
  if (ctx.impersonation) return false;
  if (!instructed) return actor.kind === 'user' && managesApp(ctx, app);
  return admitOnHolderRight(ctx, app, actor, instructed, () => managesApp(ctx, app));
}

/**
 * #3321: the manager arm of a door whose own arms need no instruction (the ticker's owner, the worker itself, a grant).
 * Those decide first for a worker, so a worker admitted on its own arm spends no instruction and writes no record
 * (acceptance 5). A person is asked as before: whether they manage decides which authority a door reports.
 */
export async function managerArmAfterOwn(ctx: Context, app: TaskApp, actor: TaskActor, ownArm: () => boolean): Promise<boolean> {
  if (actor.kind === 'worker' && ownArm()) return false;
  return actorManagesApp(ctx, app, actor, actor.instructed);
}

/**
 * #3307's check for one right of the holder: `holderRight` is judged on the holder, never on a worker grant. Sets
 * `instructed.admitted` only for the same worker the door is acting as.
 */
export async function admitOnHolderRight(
  ctx: Context, app: TaskApp, actor: TaskActor, instructed: ManagerInstruction, holderRight: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (ctx.impersonation) return false;
  await lockCallerSession(ctx.db as Prisma.TransactionClient, ctx.sessionId);
  let admission: ActAdmission;
  try {
    admission = await requireInstructedActKeepingRuns(
      ctx, app.id, instructed.claim, async () => holderRight(), readActInstruction, () => new ManagerArmRefused(),
    );
  } catch (e) {
    if (e instanceof ManagerArmRefused) return false;
    throw e;
  }
  if (actor.kind === 'user') return admission.kind === 'person';
  if (admission.kind !== 'instructed-worker' || admission.workerId !== actor.workerId) return false;
  instructed.admitted = admission;
  return true;
}

/**
 * #1726 / cor:agt:050:09 (Holger, team chat #7804): a worker may assign,
 * reassign and cancel the tasks owned by workers that report to it, directly
 * or up the `reportsTo` chain. There is no separate coordinator grant, and a
 * team with no `reportsTo` lines has no worker coordinators.
 *
 * Walked on the transaction client under the App's reportsTo graph lock, which
 * `inTaskWriteTx` takes SHARED before any row: a `reportsTo` change (or a
 * retirement, which clears one) either committed first and is seen here, or
 * waits for this write. The walk locks no rows of its own, so it adds no
 * worker-row order to conflict with the writer's (#1737 review, Diego P2-3).
 * It stops at the first worker that reports to nobody; a retired worker
 * reports to nobody, so a chain never runs through one.
 */
async function actorCoordinatesOwner(tx: Prisma.TransactionClient, actor: TaskActor, task: Pick<TaskRow, 'ownerWorkerId'>): Promise<boolean> {
  if (actor.kind !== 'worker' || !task.ownerWorkerId) return false;
  let current = task.ownerWorkerId;
  for (let hops = 0; hops < 1000; hops++) {
    const row = await tx.worker.findUnique({ where: { id: current }, select: { reportsToWorkerId: true } });
    const next = row?.reportsToWorkerId ?? null;
    if (!next) return false;
    if (next === actor.workerId) return true;
    current = next;
  }
  return false;
}

/**
 * The task's owner, (#1726) a worker the owner reports to, or whoever manages the App. #3323: the manager arm is asked
 * last, so a worker the other arms admit needs no instruction and writes no instructed-act record.
 */
export async function mayDirectTask(tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, actor: TaskActor, task: Pick<TaskRow, 'ownerWorkerId' | 'ownerUserId'>): Promise<boolean> {
  return isOwner(actor, task) || (await actorCoordinatesOwner(tx, actor, task)) || (await actorManagesApp(txCtx, app, actor, actor.instructed));
}

/**
 * #2420 (cor:agt:050:28): who may write a task's `properties` — the cor:agt:050:09 set (owner, a worker the owner
 * reports to, whoever manages the App) AND the task's own assignee; nobody else. Asked of a task row or, at creation,
 * of the facts the new row will carry. #3323: the assignee arm decides first, because the manager arm of
 * {@link mayDirectTask} would record an instructed act for a write the assignee may make on its own (cor:dmo:050:12).
 */
async function mayWriteProperties(
  tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, actor: TaskActor,
  task: Pick<TaskRow, 'ownerWorkerId' | 'ownerUserId' | 'assigneeWorkerId' | 'assigneeUserId'>,
): Promise<boolean> {
  return isAssignee(actor, task) || (await mayDirectTask(tx, txCtx, app, actor, task));
}

function sameActor(a: TaskActor, b: TaskActor): boolean {
  return a.kind === b.kind && (a.kind === 'worker'
    ? a.workerId === (b as { workerId: string }).workerId
    : a.userId === b.userId);
}

export function actorParty(actor: TaskActor): TaskParty {
  return actor.kind === 'worker' ? { workerId: actor.workerId } : { userId: actor.userId };
}

// ── Party and field validation ────────────────────────────────────────────

type PartyInput = { worker?: string | null; user?: string | null } | null | undefined;

/**
 * Resolve an owner or assignee to a party of THIS App: a worker cast into the
 * App and not retired, or a person who participates in it (#1705 assignee
 * validation). Anything else is refused with `invalidCode` — the same refusal
 * whether the ref names nobody or somebody elsewhere.
 */
async function resolveParty(
  ctx: Context,
  app: TaskApp,
  input: NonNullable<PartyInput>,
  invalidCode: 'TASK_ASSIGNEE_INVALID' | 'TASK_OWNER_INVALID',
): Promise<TaskParty> {
  const worker = input.worker?.trim() || null;
  const user = input.user?.trim() || null;
  if ((worker === null) === (user === null)) {
    throw badInput('Name exactly one of worker or user.');
  }
  // #5680, cor:api:140:01: a refusal for a reference never quotes or relays the value the caller sent, in its message
  // or its extensions. One fixed text per code; the refusal is the same whether the ref names nobody or somebody elsewhere.
  const label = invalidCode === 'TASK_OWNER_INVALID' ? 'owner' : 'assignee';
  const invalid = () =>
    taskError(invalidCode, `The ${label} you named is not a possible ${label} in this App: it must be a worker of the App that is not retired, or a person who participates in it.`);
  if (worker !== null) {
    const workerId = await resolveTaskWorkerId(ctx, app.id, worker);
    if (!workerId) throw invalid();
    const row = await ctx.db.worker.findUnique({ where: { id: workerId }, select: { appId: true, retiredAt: true } });
    if (!row || row.appId !== app.id || row.retiredAt) throw invalid();
    return { workerId };
  }
  const ref = (user as string).replace(/^@/, '');
  const row = isId(ref)
    ? await ctx.db.user.findFirst({ where: { id: ref, deletedAt: null }, select: { id: true } })
    : await ctx.db.user.findFirst({
        where: { handle: { equals: ref, mode: 'insensitive' }, deletedAt: null },
        select: { id: true },
      });
  if (!row) throw invalid();
  // The target's participation, judged on the target alone (no caller roles).
  const participates = await isAppParticipant({ db: ctx.db, userId: row.id } as Context, app);
  // (ctx.db is the write's transaction client when called from a mutation.)
  if (!participates) throw invalid();
  return { userId: row.id };
}

/** A worker ref within an App: its id, its URN, or its name. Null when it names nothing. */
export async function resolveTaskWorkerId(ctx: Context, appId: string, ref: string): Promise<string | null> {
  if (isId(ref) || ref.startsWith('hrn:')) {
    try {
      return (await resolveWorkerRefId(ctx.db, ref)).id;
    } catch (e) {
      if (e instanceof WorkerNotFoundError) return null;
      throw e;
    }
  }
  return resolveWorkerIdByName(ctx.db, appId, ref);
}

function partyColumns(prefix: 'owner' | 'assignee' | 'creator', p: TaskParty | null) {
  if (prefix === 'owner') return { ownerWorkerId: p?.workerId ?? null, ownerUserId: p?.userId ?? null };
  // `createdBy` projects the worker when createdByWorkerId is set, else the person (see the AgentTask
  // resolver), and a worker-session create stamps BOTH columns. The filter matches the projection: a
  // person is the creator only where no worker was (#2370).
  if (prefix === 'creator') {
    return p?.workerId
      ? { createdByWorkerId: p.workerId }
      : { createdBy: p?.userId ?? null, createdByWorkerId: null };
  }
  return { assigneeWorkerId: p?.workerId ?? null, assigneeUserId: p?.userId ?? null };
}

function sameParty(a: TaskParty, b: TaskParty): boolean {
  return (a.workerId ?? null) === (b.workerId ?? null) && (a.userId ?? null) === (b.userId ?? null);
}

function assigneeOf(t: TaskRow): TaskParty | null {
  if (t.assigneeWorkerId) return { workerId: t.assigneeWorkerId };
  if (t.assigneeUserId) return { userId: t.assigneeUserId };
  return null;
}

function optionalText(value: string | null | undefined, max: number, field: string): string | null {
  if (value == null) return null;
  const v = value.trim();
  if (v === '') return null;
  if (v.length > max) throw badInput(`${field} is longer than ${max} characters.`);
  return v;
}

function normalizeTitle(title: string): string {
  const t = (title ?? '').trim();
  if (t === '') throw badInput('A task needs a title.');
  if (t.length > TASK_TITLE_MAX) throw badInput(`title is longer than ${TASK_TITLE_MAX} characters.`);
  return t;
}

/** #2649 (cor:agt:050:01 References): the stored list, or BAD_USER_INPUT with a fixed message (never the target). */
function taskReferencesInput(input: unknown): TaskReference[] {
  try {
    return normalizeTaskReferences(input);
  } catch (e) {
    if (e instanceof TaskReferenceError) throw badInput(e.message);
    throw e;
  }
}

/** #3125 S2 (V46): the stored external id, or BAD_USER_INPUT with fixed text (never the value). */
function externalIdInput(input: unknown): string | null {
  try {
    return normalizeExternalId(input);
  } catch (e) {
    if (e instanceof TaskReferenceError) throw badInput(e.message);
    throw e;
  }
}

/**
 * #3125 S2: a P2002 from the partial unique index agent_tasks_app_external_id_uniq. Prisma names it by its columns
 * (app_id, external_id), or by the index name; no other unique on agent_tasks contains external_id, so that column
 * alone identifies it (app_id would also match (app_id, handle)).
 */
const EXTERNAL_ID_TARGETS = ['external_id', 'agent_tasks_app_external_id_uniq'] as const;

function refKind(kind: unknown): string {
  try {
    return referenceKind(kind);
  } catch (e) {
    if (e instanceof TaskReferenceError) throw badInput(e.message);
    throw e;
  }
}

function normalizeTags(tags: readonly string[] | null | undefined): string[] {
  if (!tags) return [];
  const out: string[] = [];
  for (const raw of tags) {
    const t = (raw ?? '').trim();
    if (t === '') continue;
    if (t.length > TASK_TAG_MAX) throw badInput(`A tag is longer than ${TASK_TAG_MAX} characters.`);
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > TASK_TAGS_MAX) throw badInput(`A task carries at most ${TASK_TAGS_MAX} tags.`);
  return out;
}

const REQUIREMENT_KEYS = new Set(['role', 'roles', 'team', 'familyIn', 'familyNotIn', 'excludeWorkers', 'minTier', 'modelGroupIn', 'modelGroupNotIn']);

type RequirementsInput = {
  roles?: string[] | null;
  team?: string | null;
  role?: string | null;
  familyIn?: string[] | null;
  familyNotIn?: string[] | null;
  excludeWorkers?: string[] | null;
  minTier?: string | null;
  modelGroupIn?: string[] | null;
  modelGroupNotIn?: string[] | null;
};

/** #2831 S2 (cor:agt:060:12): a model group name no effective group of this App carries is refused, naming it. */
async function refuseUnknownModelGroups(ctx: Context, app: TaskApp, names: string[]): Promise<void> {
  if (!names.length) return;
  const known = new Set((await loadAppModelGroups(ctx.db, app.id, { strict: true })).map((g) => g.name));
  for (const name of names) {
    if (!known.has(name)) throw taskError('MODEL_GROUP_NOT_FOUND', `No model group named "${name}" is declared for this App.`, { name });
  }
}

/** The matcher's requirements (plan §3.1). Stored for T3; validated here. */
async function normalizeRequirements(
  ctx: Context,
  app: TaskApp,
  input: RequirementsInput | null | undefined,
): Promise<Prisma.InputJsonObject | null> {
  if (!input) return null;
  // #2252 D1: there is no `maxTier`, and no other key is read here, so an unknown one is refused rather than silently
  // dropped (GraphQL validation already refuses it; this holds for any caller that reaches the resolver, MCP included).
  const unknown = Object.keys(input).filter((k) => !REQUIREMENT_KEYS.has(k));
  if (unknown.length) throw badInput(`requirements has no field ${unknown.map((k) => `"${k}"`).join(', ')}${unknown.includes('maxTier') ? ' (a task names a minimum tier, minTier, never a maximum)' : ''}.`);
  const role = optionalText(input.role, 128, 'requirements.role');
  let roles: string[] | undefined;
  if (input.roles != null) {
    if (!Array.isArray(input.roles) || input.roles.length === 0 || input.roles.length > TASK_REQUIREMENT_LIST_MAX
      || input.roles.some(r => typeof r !== 'string' || !r.trim() || r.trim().length > 128)) {
      throw badInput('requirements.roles must contain 1 to 32 nonblank roles, each at most 128 characters.');
    }
    if (role) throw badInput('Name requirements.role or requirements.roles, not both.');
    roles = [...new Set(input.roles.map(r => r.trim().toLowerCase()))];
  }
  let teamWorkerId: string | undefined;
  if (input.team != null) {
    if (typeof input.team !== 'string' || !input.team.trim()) throw badInput('requirements.team must name a live worker of this App.');
    const id = await resolveTaskWorkerId(ctx, app.id, input.team);
    const lead = id ? await ctx.db.worker.findFirst({ where: { id, appId: app.id, retiredAt: null }, select: { id: true } }) : null;
    if (!lead) throw badInput('requirements.team must name a live worker of this App.');
    teamWorkerId = lead.id;
  }
  const list = (xs: string[] | null | undefined, field: string): string[] | null => {
    if (!xs) return null;
    const out = [...new Set(xs.map((x) => (x ?? '').trim()).filter((x) => x !== ''))];
    if (out.length > TASK_REQUIREMENT_LIST_MAX) throw badInput(`${field} has more than ${TASK_REQUIREMENT_LIST_MAX} entries.`);
    if (out.some((x) => x.length > 64)) throw badInput(`An entry of ${field} is longer than 64 characters.`);
    return out.length ? out : null;
  };
  const families = (xs: string[] | null | undefined, field: string) => {
    const values = list(xs, field);
    if (!values) return null;
    const canonical = values.map(normalizeFamily);
    if (canonical.some((f) => f === null)) throw badInput(`${field} entries must be model family tokens (letters, digits, ".", "_" or "-").`);
    return [...new Set(canonical as string[])];
  };
  const familyIn = families(input.familyIn, 'requirements.familyIn');
  const familyNotIn = families(input.familyNotIn, 'requirements.familyNotIn');
  if (familyIn && familyNotIn) throw badInput('Name familyIn or familyNotIn, not both.');
  const excludeRefs = list(input.excludeWorkers, 'requirements.excludeWorkers');
  let excludeWorkerIds: string[] | null = null;
  if (excludeRefs) {
    excludeWorkerIds = [];
    for (const ref of excludeRefs) {
      const id = await resolveTaskWorkerId(ctx, app.id, ref);
      const row = id ? await ctx.db.worker.findUnique({ where: { id }, select: { appId: true } }) : null;
      if (!id || !row || row.appId !== app.id) {
        throw badInput('requirements.excludeWorkers: an entry is not a worker of this App.');
      }
      if (!excludeWorkerIds.includes(id)) excludeWorkerIds.push(id);
    }
  }
  // #2252 D1: exactly low | mid | high (cor:agt:060:06); anything else is refused, never read as "no bound".
  if (input.minTier != null && input.minTier !== 'low' && input.minTier !== 'mid' && input.minTier !== 'high') {
    throw badInput('requirements.minTier must be low, mid or high.');
  }
  // #2831 S2 (cor:agt:060:12): group names, lowercase; a name no effective group of this App carries is refused,
  // naming it, so a typo never becomes a filter that silently matches no one (In) or everyone (NotIn).
  const groupNames = (xs: string[] | null | undefined, field: string): string[] | null => {
    const values = list(xs, field);
    if (!values) return null;
    const names = values.map((v) => {
      const n = normalizeModelGroupName(v);
      if (!n) throw badInput(`${field} entries are model group names: letters, digits, ".", "_" or "-", up to 64 characters.`);
      return n;
    });
    return [...new Set(names)];
  };
  const modelGroupIn = groupNames(input.modelGroupIn, 'requirements.modelGroupIn');
  const modelGroupNotIn = groupNames(input.modelGroupNotIn, 'requirements.modelGroupNotIn');
  if (modelGroupIn || modelGroupNotIn) {
    await refuseUnknownModelGroups(ctx, app, [...(modelGroupIn ?? []), ...(modelGroupNotIn ?? [])]);
  }
  const out: Prisma.InputJsonObject = {
    ...(role ? { role } : {}),
    ...(roles ? { roles } : {}),
    ...(teamWorkerId ? { teamWorkerId } : {}),
    ...(familyIn ? { familyIn } : {}),
    ...(familyNotIn ? { familyNotIn } : {}),
    ...(excludeWorkerIds ? { excludeWorkerIds } : {}),
    ...(input.minTier ? { minTier: input.minTier } : {}),
    ...(modelGroupIn ? { modelGroupIn } : {}),
    ...(modelGroupNotIn ? { modelGroupNotIn } : {}),
  };
  return Object.keys(out).length ? out : null;
}

function parseStartBy(value: unknown): Date | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) throw badInput('startBy is not a valid date-time.');
  return d;
}

function parseFinishBy(value: unknown): Date | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) throw badInput('finishBy is not a valid date-time.');
  return d;
}

/**
 * #2648 (cor:agt:050:14, Refused values): a call that SETS the finish-by time is refused if it is in the past or
 * earlier than the start-by time; a call that sets only the start-by time is refused if it is later than the
 * finish-by time, even one that has passed. Equal times are allowed; a call that sets neither, or clears one, is not
 * checked. Thrown before any write, so a refused call changes nothing.
 */
function checkFinishBy(a: { finishBy: Date | null; startBy: Date | null; setsFinishBy: boolean; setsStartBy: boolean; now: Date }): void {
  if (a.setsFinishBy && a.finishBy) {
    if (a.finishBy.getTime() < a.now.getTime()) throw badInput('finishBy is in the past; name a time that has not passed yet.');
    if (a.startBy && a.finishBy.getTime() < a.startBy.getTime()) throw badInput('finishBy is earlier than startBy; a task cannot be due to finish before it is due to start.');
  } else if (a.setsStartBy && a.startBy && a.finishBy && a.startBy.getTime() > a.finishBy.getTime()) {
    throw badInput('startBy is later than the task\'s finishBy; a task cannot be due to start after it is due to finish.');
  }
}

/**
 * #2648 (BLIND P2 at 2c7474dc; LOCAL P2-2 at 6feb16dd): a create judges its finish-by time against the database
 * clock as the LAST statement of its write transaction, after every lock it takes (the authority anchors, the
 * counter row inside insertTask, and the blocker graph after the insert), as the edit path does. A deadline that
 * passed while the create waited is refused, and the rollback leaves nothing inserted.
 */
async function checkFinishByAtDbClock(tx: Prisma.TransactionClient, finishBy: Date | null, startBy: Date | null): Promise<void> {
  if (!finishBy) return;
  const [{ at }] = await tx.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp() AS at`;
  checkFinishBy({ finishBy, startBy, setsFinishBy: true, setsStartBy: startBy !== null, now: at });
}

// ── Audit stamping (#1610 actor shape) ────────────────────────────────────

function createdStamp(ctx: Context) {
  const a = currentActor();
  return {
    createdBy: ctx.userId ?? null, createdByWorkerId: a.workerId, createdByAgentId: a.agentId,
    updatedBy: ctx.userId ?? null, updatedByWorkerId: a.workerId, updatedByAgentId: a.agentId,
  };
}
function updatedStamp(ctx: Context) {
  const a = currentActor();
  return { updatedBy: ctx.userId ?? null, updatedByWorkerId: a.workerId, updatedByAgentId: a.agentId };
}
function assignedStamp(ctx: Context, at: Date) {
  const a = currentActor();
  return { assignedAt: at, assignedBy: ctx.userId ?? null, assignedByWorkerId: a.workerId, assignedByAgentId: a.agentId };
}

// ── Transactions ──────────────────────────────────────────────────────────

/** Row-lock a task inside a transaction and return its current state. */
async function lockTask(tx: Prisma.TransactionClient, taskId: string): Promise<TaskRow | null> {
  await tx.$queryRaw`SELECT id FROM agent_tasks WHERE id = ${taskId} FOR UPDATE`;
  return tx.agentTask.findUnique({ where: { id: taskId } });
}

/** The in-transaction gate refused: concealed by the caller as its own not-found. */
class TaskGateRefused extends Error {}

/**
 * Run a task write under the authority it depends on (#1713 review, Diego
 * P2-A). Takes the App's authority anchors SHARED (the revokers take them
 * EXCLUSIVELY), locks the caller's AppMember row and the bound worker's row
 * FOR SHARE, then re-runs the actor gate and the lifecycle checks on the
 * transaction client: the actor must be the same one the request resolved
 * before the wait. A refusal discovered here is `refused()` — the caller's
 * concealment — except an uninstall that won the race, which says so.
 */
export async function inTaskWriteTx<T>(
  ctx: Context,
  app: TaskApp,
  actor: TaskActor | RunCreator | KeyCreator,
  refused: () => GraphQLError,
  write: (tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp) => Promise<T>,
  /**
   * `lockMode: 'exclusive'` for a writer that UPDATEs the anchored App row itself: it cannot upgrade a shared hold
   * without deadlocking its peers. `stopFence` (#2022): the App's stop fence, taken after the anchors and BEFORE the
   * reportsTo graph lock (src/lib/stopSignals/state.ts, the lock order). Every task write holds it shared, so an
   * assignment decision and a stop signal change are ordered; a stop signal writer asks for it exclusive.
   */
  options: {
    lockMode?: 'shared' | 'exclusive';
    stopFence?: 'shared' | 'exclusive';
    taskGraph?: 'shared' | 'exclusive';
    /**
     * #2162: the workers whose per-worker assignment lock this write takes (src/lib/agentTasks/workerLock.ts), right
     * after the reportsTo graph and BEFORE the app_members and workers rows below, so every task write takes it in
     * one order with the matcher, a session bind and a context reset's steps (Dan, #29368: inside `write()` it would
     * come after the worker row and cycle).
     */
    lockWorkerIds?: readonly (string | null | undefined)[];
    /** #3243: fill and lock the whole live candidate pool at the existing graph-before-worker point. */
    lockWorkerPool?: Set<string>;
    /**
     * #4167: the App anchor and the in-transaction re-check admit an UNINSTALLED (not deleted) App — only
     * `revokeGrant`, whose manager arm the ruling widens. A deleted App still refuses everywhere, and every
     * other task write keeps the liveness check.
     */
    allowUninstalledApp?: boolean;
    /** #5899: take the App's wake-budget lock before the worker rows (wake issuance's order: budget, then worker). */
    wakeBudgetLock?: boolean;
  } = {},
): Promise<T> {
  const anchors: AuthorityAnchor[] = [
    { kind: 'app', id: app.id },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
  ];
  const workerId = currentActor().workerId;
  let fresh: TaskApp | null = null;
  try {
    return await withAuthorizedTx(
      ctx,
      anchors,
      async (txCtx) => {
        fresh = await txCtx.db.app.findUnique({ where: { id: app.id }, select: APP_SELECT });
        if (!fresh) throw new TaskGateRefused();
        if (actor.kind === 'run') {
          await requireRunLive(txCtx, fresh, actor.runId);
        } else if (actor.kind === 'appKey') {
          // The same key, still live, of this App and a live org, sending no session: the read gate, re-run locked.
          if (appKeyCaller(txCtx)?.appKeyId !== actor.appKeyId || !(await keyMayReadApp(txCtx, fresh))) throw new TaskGateRefused();
        } else {
          const again = await resolveTaskActor(txCtx, fresh);
          if (!again || !sameActor(again, actor)) throw new TaskGateRefused();
        }
        // No deleted clause here by design: the anchor liveness check above carries the deleted exclusion for
        // every writer, opted-in or not; this re-check only relaxes the UNINSTALLED refusal, never that one.
        requireWritable(txCtx, fresh, { allowUninstalled: options.allowUninstalledApp });
      },
      (tx, txCtx) => {
        // #3323: an admission belongs to the attempt that judged it; a retried attempt judges again.
        if ('instructed' in actor && actor.instructed) actor.instructed.admitted = null;
        return write(tx, txCtx, fresh as TaskApp);
      },
      {
        lockMode: options.lockMode,
        allowUninstalledApp: options.allowUninstalledApp,
        afterLock: async (tx) => {
          await lockStopFence(tx, app.id, options.stopFence ?? 'shared');
          await lockTaskGraph(tx, app.id, options.taskGraph ?? 'shared');
          // #1726: the reportsTo graph, SHARED, before any membership or worker
          // row (src/lib/workerReportsTo.ts, the lock protocol). The chain arm
          // of cor:agt:050:09 then reads a graph no writer can change before
          // this commits.
          await lockAppReportsTo(tx, app.id, 'shared');
          if (options.lockWorkerPool) {
            const pool = await tx.worker.findMany({ where: { appId: app.id, retiredAt: null }, select: { id: true } });
            for (const w of pool) options.lockWorkerPool.add(w.id);
          }
          const workers = [...(options.lockWorkerIds ?? []), ...(options.lockWorkerPool ?? [])];
          if (workers.length) await lockWorkersForAssignment(tx, workers);
          if (ctx.userId) {
            await tx.$queryRaw`SELECT 1 FROM app_members WHERE app_id = ${app.id} AND user_id = ${ctx.userId} FOR SHARE`;
          }
          if (options.wakeBudgetLock) await lockWakeBudget(tx, app.id);
          if (workerId) await tx.$queryRaw`SELECT 1 FROM workers WHERE id = ${workerId} FOR SHARE`;
        },
      },
    );
  } catch (e) {
    const denied = e instanceof TaskGateRefused || (e instanceof Error && e.message === 'Forbidden');
    if (!denied) throw e;
    const now = await ctx.db.app.findUnique({ where: { id: app.id }, select: { deletedAt: true, uninstalledAt: true } });
    if (now && !now.deletedAt && now.uninstalledAt) {
      throw taskError('APP_UNINSTALLED', 'This App is uninstalled; its tasks are read-only.');
    }
    throw refused();
  }
}

/**
 * The shared shape of every mutation on an existing task: resolve the actor
 * (concealing an unreadable task), then — inside `inTaskWriteTx` — re-gate,
 * lock the task row, re-read it, and run `act` on the locked state with the
 * TRANSACTION context, so the authorization and state checks inside `act` see
 * exactly the row and the authority they depend on.
 */
/** #5810: the refusal `refusal` of a task write, recorded first when the caller is a host key (`task_write`, with its code); returned for the caller to throw. */
async function keyTaskWriteRefusal(ctx: Context, refusal: Error): Promise<Error> {
  const key = appKeyCaller(ctx);
  if (key) await recordedKeyCall(ctx.db as PrismaClient, key, 'task_write', () => Promise.reject(refusal), null).catch(() => undefined);
  return refusal;
}

export async function mutateTask(
  ctx: Context,
  taskRef: string,
  act: (tx: Prisma.TransactionClient, task: TaskRow, actor: TaskActor, app: TaskApp, txCtx: Context, locked: ReadonlySet<string>) => Promise<void>,
  /**
   * #2162: the workers to take the per-worker lock on (src/lib/agentTasks/workerLock.ts), before any row. `assignee`
   * is the task's current worker assignee, read unlocked and then re-checked under the task's row lock: if it moved
   * in between, the write is retried once, then refused TASK_CONFLICT. `workers` are named by the write itself (a new
   * assignee).
   */
  locks: { taskGraph?: 'shared' | 'exclusive'; assignee?: boolean; workers?: (appId: string) => Promise<(string | null)[]> } = {},
  /** #3323: the instruction a door wired for S4a was called with; the App-manager arm judges it ({@link actorManagesApp}). */
  instruction?: ActInstruction | null,
): Promise<TaskRow> {
  const readable = await loadReadableTask(ctx, taskRef);
  // #5810 (cor:agt:070:07): no App key is admitted to a task write (resolveTaskActor needs a user and a key has none), so
  // the key's whole call is this refusal, and a host key's refusal is recorded as a use, in a write of its own.
  if (!readable) throw await keyTaskWriteRefusal(ctx, notFound(taskRef));
  // #2553: AT0 is the platform's own row; no operation changes it, and it reads as a task for every other purpose.
  if (readable.task.handle === PROJECT_ZERO_HANDLE) {
    throw taskError('TASK_PROJECT_ZERO_FIXED', 'AT0 ("No project") is the platform\'s reserved project; no operation changes it.', { taskId: taskRef });
  }
  // #2553: the caller's spelling (an id or a handle) is echoed in refusals; every query below runs on the id.
  const taskId = readable.task.id;
  const { app } = readable;
  const actor = withInstruction(readable.actor, instruction);
  requireWritable(ctx, app);
  for (let attempt = 0; ; attempt += 1) {
    const named = locks.workers ? await locks.workers(app.id) : [];
    const expected = locks.assignee
      ? (await ctx.db.agentTask.findUnique({ where: { id: taskId }, select: { assigneeWorkerId: true } }))?.assigneeWorkerId ?? null
      : null;
    try {
      await inTaskWriteTx(ctx, app, actor, () => notFound(taskRef), async (tx, txCtx, freshApp) => {
        const task = await lockTask(tx, taskId);
        if (!task || task.appId !== freshApp.id) throw notFound(taskRef);
        if (locks.assignee && task.assigneeWorkerId !== expected) throw new AssigneeMoved();
        await act(tx, task, actor, freshApp, txCtx, new Set([expected, ...named].filter((id): id is string => Boolean(id))));
      }, { lockWorkerIds: [expected, ...named], taskGraph: locks.taskGraph });
      break;
    } catch (e) {
      if (!(e instanceof AssigneeMoved)) throw e;
      if (attempt > 0) {
        throw taskError('TASK_CONFLICT', "The task's assignee changed while this write waited; read the task and try again.", { taskId: taskRef });
      }
    }
  }
  // #2694 (cor:agt:020:11 r3): a worker's accepted task write through its own live session is that worker driving it.
  if (actor.kind === 'worker' && ctx.sessionId) await touchSessionIfLive(ctx.db as never, ctx.sessionId, actor.workerId);
  return ctx.db.agentTask.findUniqueOrThrow({ where: { id: taskId } });
}

/**
 * #2162: the worker a write locks for moved between the unlocked read that chose the per-worker lock and the row lock
 * (the task's assignee, or the worker a ref resolves to).
 */
class AssigneeMoved extends Error {}

/**
 * #2162 (cor:agt:050:27 §4, R118): a worker under a `resetting` mark takes no new work on any path. Asked under the
 * worker's per-worker lock, so a claim cannot slip in between this check and the write.
 */
async function refuseResettingAssignee(tx: Prisma.TransactionClient, appId: string, workerId: string | null | undefined): Promise<void> {
  if (!workerId) return;
  if (await isWorkerResetting(tx, workerId, appId, new Date())) {
    throw taskError('WORKER_RESETTING', 'This worker is resetting its context; it takes no work until its relaunched agent acts.', { workerId });
  }
}

/** The worker a party input names, resolved unlocked to choose the per-worker lock; the write re-checks it locked. */
async function partyWorkerForLock(ctx: Context, appId: string, input: PartyInput): Promise<string | null> {
  const ref = input?.worker?.trim();
  return ref ? resolveTaskWorkerId(ctx, appId, ref) : null;
}

/**
 * #4494: the remedy a refused review-seat or verdict call names. Text only: the codes and every accept/refuse outcome are unchanged.
 * A seat binds only while its task is live (schedule, freeze, seat, verdict, finish); when it cannot bind, the signed PR receipt at the exact head is the record.
 */
export const SEAT_RECEIPT_REMEDY = 'Post the verdict as a signed PR receipt at the exact head, which is the record when a seat cannot bind.';

export function refuseEnded(task: TaskRow, remedy?: string): void {
  if (ENDED.includes(task.status)) {
    throw taskError('TASK_ENDED', `This task is ${task.status}; an ended task never moves again.${remedy ? ` ${remedy}` : ''}`, {
      taskId: task.id, status: task.status,
    });
  }
}

// ── Mutations ─────────────────────────────────────────────────────────────

/** #2646: the overrides of a clone; every field is optional, and a field left out keeps the source's value. */
type CloneInput = Partial<Pick<CreateInput, 'title' | 'description' | 'source' | 'tags' | 'references' | 'closeSessionWhenDone' | 'finishWithChild' | 'endConditions' | 'priority' | 'properties' | 'requirements' | 'owner' | 'assignee' | 'status' | 'startBy' | 'finishBy' | 'project' | 'isProject' | 'parentTaskRef'>>;

type CreateInput = {
  match?: boolean | null;
  appRef?: string | null;
  parentTaskRef?: string | null;
  title: string;
  priority?: number | null;
  blockedBy?: string[] | null;
  description?: string | null;
  source?: string | null;
  /** #3125 S2 (V29, V46): the claim on an outside item; set only here. */
  externalId?: unknown;
  owner?: PartyInput;
  assignee?: PartyInput;
  requirements?: RequirementsInput | null;
  /** #4291 (cor:agt:050:01): the task's own run settings; validated by `validateTaskRunSettings`. */
  runSettings?: unknown;
  startBy?: unknown;
  /** #2648 (cor:agt:050:14): the finish-by deadline; exempts the task from every stall window. */
  finishBy?: unknown;
  tags?: string[] | null;
  closeSessionWhenDone?: boolean | null;
  /** #5910: the platform finishes the task once every direct child is finished (cor:agt:050:08 exception). Default false. */
  finishWithChild?: boolean | null;
  /** #4856: the end conditions a finish must meet (TaskEndCondition names). Default none. */
  endConditions?: unknown;
  status?: string | null;
  /** #2553: make a top-level PROJECT (AT1, AT2, ...) instead of a task under AT0. Not with a parentTaskRef. #4997: also sets the project marker. */
  project?: boolean | null;
  /** #4997 (cor:agt:050:01 Project marker): mark any task, nested or under AT0, as a project. `false` with `project: true` is refused. */
  isProject?: boolean | null;
  /** #2420 (cor:agt:050:28): the task's own properties; left out, not refused, for a creator who may not write them. */
  properties?: unknown;  /** #2649 (cor:agt:050:01 References): any creator may set them, as it sets the title. */
  references?: unknown;
};

/**
 * The one place a new task row, its events and its queue entry are written (cor:agt:050:03, :11), for a task made
 * by a person, a worker's session or a headless run. The caller has authorized and resolved the parties.
 */
async function insertTask(
  tx: Prisma.TransactionClient,
  a: {
    app: TaskApp; parentId: string | null; title: string; description: string | null; source: string | null;
    /** #3125 S2: already validated by the caller; set only here, at creation (V29). */
    externalId?: string | null;
    tags: string[]; references?: TaskReference[]; startBy: Date | null; finishBy?: Date | null; closeSessionWhenDone: boolean; priority?: number;
    /** #5910: validated by the caller ({@link finishWithChildInput}); default false. */
    finishWithChild?: boolean;
    /** #4856: validated by the caller ({@link endConditionsInput}); default none. */
    endConditions?: StoredTaskEndCondition[];
    requirements: Prisma.InputJsonObject | null; owner: TaskParty; assignee: TaskParty | null;
    /** #4291: already validated against `requirements` by the caller; set only here, at creation. */
    runSettings?: TaskRunSettings | null;
    /** #2420: already normalized and schema-checked by the caller, which also decided the creator may set it. */
    properties?: Prisma.InputJsonObject | null;
    created: Record<string, unknown>; assigned: Record<string, unknown>; evActor: EventActor;
    /** #3132 (rulings:0009): whom a key's or run's create was for, recorded as each event's subject (never its actor). */
    evFor?: TaskParty | null;
    /** #1754: a backlog task is parked, never queued (cor:agt:050:02). Default pending. */
    status?: 'backlog' | 'pending';
    /** #2553: make a top-level PROJECT (numbered from the App's project counter) instead of a child of AT0. */
    project?: boolean;
    /** #4997: the project marker, decided by the caller ({@link resolveProjectMarker}); set only here, at creation. */
    isProject?: boolean;
    matchPending?: boolean;
    /** #2646: the task a clone was made from; set only here, at creation, and named in the one task.created event. */
    clonedFromId?: string | null;
  },
): Promise<{ id: string; queued: boolean }> {
  // #2022 (cor:agt:090:03): a stop signal refuses making a covered worker the assignee, at creation too.
  if (a.assignee?.workerId) await refuseStoppedAssignee(tx, a.app.id, a.assignee.workerId, new Date());
  // #2553: the handle. A task with no project is a child of the App's reserved AT0 (`project` makes a top-level
  // project instead); its number comes from its PARENT's counter row (the project counter for a project), not the App
  // row (which stays a SHARED authority anchor) and not the parent task row (a read, since handles are immutable).
  // LOCK ORDER: the counter row is taken after the anchors, the stop fence, the graph and worker locks and the
  // caller's parent-task lock, immediately before the insert, and nothing is locked after it. The upsert is atomic, so
  // two creates never read the same value. A rolled-back create rolls the counter back too, so only committed numbers
  // are ever spent.
  let parentId = a.parentId;
  if (!parentId && !a.project) {
    parentId = await ensureProjectZero(tx, a.app.id, a.owner);
    if (!parentId) throw taskError('TASK_PROJECT_ZERO_MISSING', 'This App has no "No project" project yet and none could be made for it.');
  }
  let parentHandle: string | null = null;
  if (parentId) {
    parentHandle = (await tx.agentTask.findUnique({ where: { id: parentId }, select: { handle: true } }))?.handle ?? null;
    if (parentHandle && handleDepth(parentHandle) >= MAX_HANDLE_DEPTH) {
      throw taskError('TASK_TOO_DEEP', `Tasks nest at most ${MAX_HANDLE_DEPTH} levels deep, counting the project; create this task under a shallower parent.`, { taskId: parentId });
    }
  }
  const [counter] = parentId
    ? await tx.$queryRaw<Array<{ last_number: bigint }>>`
        INSERT INTO agent_task_counters (id, app_id, parent_task_id, last_number)
        VALUES (replace(gen_random_uuid()::text, '-', ''), ${a.app.id}, ${parentId}, 1)
        ON CONFLICT (app_id, parent_task_id) DO UPDATE SET last_number = agent_task_counters.last_number + 1
        RETURNING last_number`
    : await tx.$queryRaw<Array<{ last_number: bigint }>>`
        INSERT INTO agent_task_counters (id, app_id, parent_task_id, last_number)
        VALUES (replace(gen_random_uuid()::text, '-', ''), ${a.app.id}, NULL, 1)
        ON CONFLICT (app_id) WHERE parent_task_id IS NULL DO UPDATE SET last_number = agent_task_counters.last_number + 1
        RETURNING last_number`;
  // cor:urn:010:01 (Vera, #40303): a handle is a URN leaf of at most 64 characters, so a create whose handle would be
  // longer is refused like a too-deep one. Nothing is written: this transaction rolls back, counter increment included.
  const handle = composeTaskHandle(parentHandle, counter!.last_number);
  if (handle.length > MAX_HANDLE_LENGTH) {
    throw taskError('TASK_TOO_DEEP', `A task handle is at most ${MAX_HANDLE_LENGTH} characters; create this task under a shallower parent.`, { taskId: parentId });
  }
  // #3125 S2 (V45, cor:agt:120:02): the INSERT is the uniqueness judgement, after every gate above, so only a caller
  // who may create here can ever learn that its own App already holds the external id. A violation of exactly that
  // index is TASK_EXTERNAL_ID_TAKEN, naming no task; the transaction rolls back, counter increment included.
  const created = await tx.agentTask.create({
    data: {
      appId: a.app.id,
      taskNumber: counter!.last_number,
      handle,
      externalId: a.externalId ?? null,
      title: a.title, description: a.description, source: a.source, tags: a.tags, references: a.references ?? [], startBy: a.startBy,
      finishBy: a.finishBy ?? null,
      closeSessionWhenDone: a.closeSessionWhenDone,
      finishWithChild: a.finishWithChild ?? false,
      endConditions: a.endConditions ?? [],
      priority: a.priority ?? 1,
      status: a.status ?? 'pending',
      parentTaskId: parentId,
      clonedFromId: a.clonedFromId ?? null,
      isProject: a.isProject ?? a.project === true,
      requirements: a.requirements ?? Prisma.DbNull,
      runFamily: a.runSettings?.family ?? null, runModel: a.runSettings?.model ?? null,
      runTier: a.runSettings?.tier ?? null, runEffort: a.runSettings?.effort ?? null,
      matchPending: a.matchPending ?? false,
      properties: a.properties ?? Prisma.DbNull,
      ...partyColumns('owner', a.owner),
      ...partyColumns('assignee', a.assignee),
      ...(a.assignee ? a.assigned : {}),
      ...a.created,
    },
    select: { id: true },
  }).catch((e: unknown) => {
    if (a.externalId != null && isUniqueViolationOn(e, EXTERNAL_ID_TARGETS)) {
      throw taskError('TASK_EXTERNAL_ID_TAKEN', 'This App already has an active task for that external id.');
    }
    throw e;
  });
  await appendTaskEvent(tx, {
    appId: a.app.id, taskId: created.id, actor: a.evActor, forParty: a.evFor,
    // The owner rides the event (#1757): a named owner is visible to the
    // event stream — and so to the alarm chain — from creation.
    event: { type: 'task.created', parentTaskId: a.parentId, owner: a.owner, hasAssignee: a.assignee !== null, clonedFromTaskId: a.clonedFromId ?? null },
  });
  if (a.properties) {
    await appendTaskEvent(tx, {
      appId: a.app.id, taskId: created.id, actor: a.evActor, forParty: a.evFor,
      event: { type: 'task.properties-changed', from: null, to: propertiesFingerprint(a.properties) },
    });
  }
  if (a.assignee) {
    await appendTaskEvent(tx, {
      appId: a.app.id, taskId: created.id, actor: a.evActor, forParty: a.evFor,
      event: { type: 'task.assigned', assignee: a.assignee, closeSessionWhenDone: a.closeSessionWhenDone },
    });
  } else if ((a.status ?? 'pending') === 'pending') {
    // #1707: the task enters the queue (cor:agt:050:03, :11). A backlog task
    // never does — it is parked (#1754, cor:agt:050:02).
    await appendTaskEvent(tx, { appId: a.app.id, taskId: created.id, actor: a.evActor, forParty: a.evFor, event: { type: 'assignment.queued' } });
  }
  return { id: created.id, queued: a.assignee === null && (a.status ?? 'pending') === 'pending' };
}

/**
 * #1756 (cor:agt:050:06, Holger team chat #7799): a headless run creates a root task in its OWN App, attributed to
 * the run. Roots only; the run is recorded as creator (no person, worker or agent is credited); the owner is named,
 * or defaults to the person the run acts for, and must participate like any owner (a run is never a party itself).
 * Judged under the App's authority anchors with the run row held, so a run that finished, an App that was
 * uninstalled or deleted, or a participant who left cannot be written around.
 */
export async function createRootTaskForRun(
  principal: Context,
  run: { id: string; appId: string },
  input: Omit<CreateInput, 'parentTaskRef' | 'status'> & { parentTaskRef?: unknown; status?: never },
) {
  // #1832: a run's root task is created pending (queued unless an assignee is named); a status is refused, never silently dropped. The type is `never` so a typed caller cannot pass one; an untyped one (the run tool) is caught here.
  if (input.status != null) throw badInput('A run-created task takes no status; it is created pending.');
  if (input.parentTaskRef != null && input.parentTaskRef !== '') throw badInput('A run creates root tasks only; it names no parentTaskRef.');
  if (input.appRef) {
    let namedAppId: string | null = null;
    try {
      namedAppId = (await resolveAppRef(principal.db, input.appRef)).id;
    } catch (e) {
      if (!isAppRefResolutionFailure(e)) throw e;
    }
    // Another App, or none: the same answer as a missing one.
    if (namedAppId !== run.appId) throw appNotFound(input.appRef);
  }
  const app = await loadApp(principal, run.appId);
  if (!app || app.deletedAt) throw appNotFound(run.appId);
  const title = normalizeTitle(input.title);
  const description = optionalText(input.description, TASK_DESCRIPTION_MAX, 'description');
  const source = optionalText(input.source, TASK_SOURCE_MAX, 'source');
  const tags = normalizeTags(input.tags);
  const startBy = parseStartBy(input.startBy);
  const finishBy = parseFinishBy(input.finishBy);
  const closeSessionWhenDone = input.closeSessionWhenDone ?? false;
  const finishWithChild = finishWithChildInput(input.finishWithChild);
  const endConditions = endConditionsInput(input.endConditions);
  const now = new Date();
  const evActor: EventActor = { userId: null, workerId: null, agentId: null, runId: run.id };
  const lockedAssignee = await partyWorkerForLock(principal, app.id, input.assignee);
  const made = await inTaskWriteTx(principal, app, { kind: 'run', runId: run.id }, () => appNotFound(run.appId), async (tx, txCtx, fresh) => {
    const requirements = await normalizeRequirements(txCtx, fresh, input.requirements);
    let owner: TaskParty;
    if (input.owner) owner = await resolveParty(txCtx, fresh, input.owner, 'TASK_OWNER_INVALID');
    else if (principal.userId) owner = await resolveParty(txCtx, fresh, { user: principal.userId }, 'TASK_OWNER_INVALID');
    else throw taskError('TASK_OWNER_REQUIRED', 'A run that acts for no person names the task\'s owner: a worker of the App or a person who participates in it.');
    const assignee = input.assignee ? await resolveParty(txCtx, fresh, input.assignee, 'TASK_ASSIGNEE_INVALID') : null;
    if (assignee?.workerId && assignee.workerId !== lockedAssignee) {
      throw taskError('TASK_CONFLICT', 'The assignee named changed while this write waited; try again.');
    }
    // #2162 (cor:agt:050:27 §4): never onto a worker that is resetting.
    await refuseResettingAssignee(tx, fresh.id, assignee?.workerId);
    const inserted = await insertTask(tx, {
      app: fresh, parentId: null, title, description, source, tags, startBy, finishBy, closeSessionWhenDone, finishWithChild, endConditions, requirements, owner, assignee,
      created: { createdBy: null, createdByWorkerId: null, createdByAgentId: null, createdByRunId: run.id, updatedBy: null, updatedByWorkerId: null, updatedByAgentId: null },
      assigned: { assignedAt: now, assignedBy: null, assignedByWorkerId: null, assignedByAgentId: null },
      evActor,
    });
    await checkFinishByAtDbClock(tx, finishBy, startBy);
    return inserted;
  }, { lockWorkerIds: [lockedAssignee] });
  if (made.queued) await matchAfterChange(principal.db, app.id);
  return principal.db.agentTask.findUniqueOrThrow({ where: { id: made.id } });
}

/** #2644: priority/blockers use exactly the existing assigner set, never the assignee alone. */
async function requireTaskDirection(tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, actor: TaskActor, task: TaskRow) {
  if (!(await mayDirectTask(tx, txCtx, app, actor, task))) throw taskError('TASK_NOT_OWNER', 'Only whoever may assign this task sets its priority or blockers.', { taskId: task.id });
}
/** Unknown, unreadable and cross-App blocker refs have the same concealed answer. */
async function blockerRef(ctx: Context, appId: string, ref: string): Promise<string> {
  const id = await resolveTaskRef(ctx, ref, appId);
  const row = id ? await ctx.db.agentTask.findUnique({ where: { id }, select: { appId: true, handle: true } }) : null;
  if (!row || row.appId !== appId) throw notFound(ref);
  return id!;
}
function requireBlockerState(task: TaskRow) {
  if (task.status !== 'backlog' && task.status !== 'pending') throw taskError('TASK_INVALID_TRANSITION', 'Blockers change only on backlog or pending tasks.', { taskId: task.id });
}

/**
 * #2644 / cor:agt:050:01: the in-transaction priority door, also for #2645.
 * Caller must enter inTaskWriteTx and lock the task before calling; this
 * function owns the value, authority, lifecycle, write and event together.
 */
export async function setTaskPriorityInTx(tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, actor: TaskActor, task: TaskRow, value: number) {
  const priority = taskPriority(value);
  await requireTaskDirection(tx, txCtx, app, actor, task);
  refuseEnded(task);
  await tx.agentTask.update({ where: { id: task.id }, data: { priority, ...updatedStamp(txCtx) } });
  await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(txCtx.userId), event: { type: 'task.priority', priority } });
}
/**
 * #2644 / cor:agt:050:02: the in-transaction link door, also for #2645.
 * Enter inTaskWriteTx with taskGraph: 'exclusive', BEFORE locking the task.
 * Never upgrade a shared graph lock after taking a task row. Never open a nested
 * transaction from an edit; post-commit matching is the outer caller's job.
 */
export async function changeTaskBlockerInTx(tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, actor: TaskActor, task: TaskRow, ref: string, operation: 'add' | 'remove'): Promise<boolean> {
  await requireTaskDirection(tx, txCtx, app, actor, task);
  requireBlockerState(task);
  const id = await blockerRef(txCtx, app.id, ref);
  const existed = await tx.agentTaskBlocker.count({ where: { taskId: task.id, blockerTaskId: id } });
  if (operation === 'add') await addTaskBlocker(tx, task.id, id);
  else await removeTaskBlocker(tx, task.id, id);
  if ((operation === 'add' && !existed) || (operation === 'remove' && existed)) {
    await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(txCtx.userId),
      event: { type: operation === 'add' ? 'task.blocker-added' : 'task.blocker-removed', blockerTaskId: id } });
    return true;
  }
  return false;
}

// ── Creating a task: one judgement shared by createAgentTask and createAgentTasks ──

/** #2653 (cor:agt:050:06): the most tasks one createAgentTasks call may create. */
export const TASK_BATCH_MAX = 25;

/**
 * A create judged before its transaction: the App and actor it resolved to, its parent, its normalized fields and
 * the advice decided so far. Built by {@link prepareTaskCreate}; written by {@link applyTaskCreate}.
 */
/**
 * #2646: what a clone only copied. Copied properties or a copied priority the caller may not set are left out, never
 * refused; copied requirements are checked as a create checks them, so a model group removed since refuses the clone.
 */
type CloneCopy = { sourceId: string; priorityCopied: boolean; propertiesCopied: boolean; requirements?: Prisma.JsonValue | null };

type PreparedCreate = {
  input: CreateInput;
  /** #2646: set only by cloneAgentTask, after the create is prepared. */
  clone?: CloneCopy;
  /** The caller's spelling of the parent (an id or a handle), echoed in refusals; null for a root task. */
  parentRef: string | null;
  /** The parent's canonical id once it resolved. */
  parentTaskId: string | null;
  app: TaskApp;
  actor: TaskActor;
  priority: number;
  title: string; description: string | null; source: string | null; tags: string[];
  references: TaskReference[]; externalId: string | null;
  /** #4997: the project marker this create sets. */
  isProject: boolean;
  startBy: Date | null; finishBy: Date | null; closeSessionWhenDone: boolean;
  /** #5910: the finishWithChild flag this create sets. */
  finishWithChild: boolean;
  /** #4856: the end conditions this create states. */
  endConditions: StoredTaskEndCondition[];
  status: 'backlog' | 'pending';
  /** #2198: advice decided inside the write transaction, filed after it commits. */
  warn: TaskWarningCode[];
  /** #2162: the worker the named assignee resolved to, unlocked, so the write takes its per-worker lock first. */
  lockedAssignee: string | null;
  /** The concealment for a refusal discovered inside the write transaction. */
  refused: () => GraphQLError;
};

/**
 * Everything a create judges before its transaction (cor:agt:050:06 root, :07 child): the App and actor, the
 * parent's readability, and the fields. `inApp` (#2653) is the App a createAgentTasks call names: a parent in another
 * App reads as not found, and a root task naming another App is refused as that App is.
 */
async function prepareTaskCreate(
  ctx: Context, input: CreateInput, inApp?: { app: TaskApp; actor: TaskActor },
  /** #4997: a clone decides the marker itself from the source and its overrides ({@link cloneProjectMarker}). */
  opts?: { isProject: boolean },
): Promise<PreparedCreate> {
  if (!input) throw badInput('input is required.');
  const parentRef = input.parentTaskRef?.trim() || null;
  if (input.project && parentRef) throw badInput('A project is a top-level task: it takes no parentTaskRef.');
  // #4997: judged from the input alone, before any read, so a contradiction writes nothing and reveals nothing.
  const isProject = opts ? opts.isProject : resolveProjectMarker(input.project, input.isProject);
  // A top-level task is a project (ruling A), so a clone that would make an unmarked one is the same contradiction;
  // the database marks every top-level task other than AT0 (prisma/agent-task-project-marker-invariants.sql).
  if (input.project === true && !isProject) throw badInput('project: true makes a project, so it cannot be combined with isProject: false.');
  // #2553: the parent's canonical id once it resolves (a handle is an alias); `parentRef` stays the caller's spelling for echoes.
  let parentTaskId: string | null = null;
  let app: TaskApp;
  let actor: TaskActor;
  if (parentRef) {
    const readable = await loadReadableTask(ctx, parentRef);
    if (!readable || (inApp && readable.app.id !== inApp.app.id)) throw notFound(parentRef);
    ({ app, actor } = readable);
    parentTaskId = readable.task.id;
    // #2553: AT0 is the implicit parent of a task with no project, never a parent a caller names: a plain create takes
    // the ROOT gate and owner rules (this input names no parent), so naming AT0 would reach the child gate instead.
    if (readable.task.handle === PROJECT_ZERO_HANDLE) throw badInput('AT0 is the reserved "No project" project: omit parentTaskRef to make a task with no project.');
    // A parent in another App reads as not-found: no cross-App oracle (#1705).
    if (input.appRef) {
      let namedAppId: string | null = null;
      try {
        namedAppId = (await resolveAppRef(ctx.db, input.appRef)).id;
      } catch (e) {
        if (!isAppRefResolutionFailure(e)) throw e;
      }
      if (namedAppId !== app.id) throw notFound(parentRef);
    }
  } else if (inApp) {
    // #2653: a root task of a call is in the call's App; naming any other is refused as that App is (no oracle: a
    // missing App, one you do not participate in and another App you do all read alike).
    if (input.appRef) {
      let namedAppId: string | null = null;
      try {
        namedAppId = (await resolveAppRef(ctx.db, input.appRef)).id;
      } catch (e) {
        if (!isAppRefResolutionFailure(e)) throw e;
      }
      if (namedAppId !== inApp.app.id) throw appNotFound(input.appRef);
    }
    ({ app, actor } = inApp);
  } else {
    if (!input.appRef) throw badInput('Name the App for a root task (or a parentTaskRef for a child task).');
    ({ app, actor } = await resolveParticipatedApp(ctx, input.appRef));
  }
  requireWritable(ctx, app);

  const priority = taskPriority(input.priority);
  const title = normalizeTitle(input.title);
  const description = optionalText(input.description, TASK_DESCRIPTION_MAX, 'description');
  const source = optionalText(input.source, TASK_SOURCE_MAX, 'source');
  const tags = normalizeTags(input.tags);
  // #2649: judged with the other fields, before any transaction, so a refused list writes nothing.
  const references = taskReferencesInput(input.references);
  // #3125 S2 (V46): judged with the other fields after the App gate above, so a refused value writes nothing.
  const externalId = externalIdInput(input.externalId);
  const startBy = parseStartBy(input.startBy);
  const finishBy = parseFinishBy(input.finishBy);
  const closeSessionWhenDone = input.closeSessionWhenDone ?? false;
  const finishWithChild = finishWithChildInput(input.finishWithChild);
  const endConditions = endConditionsInput(input.endConditions);
  // #1754: backlog or pending — and a backlog task carries no assignee.
  const status = normalizeCreateStatus(input.status);
  if (input.match != null && typeof input.match !== 'boolean') throw badInput('match must be a boolean.');
  if (input.match && (status !== 'pending' || input.assignee)) throw badInput('match requires a pending task with no explicit assignee.');
  if (status === 'backlog' && input.assignee) {
    throw badInput('A backlog task has no assignee (cor:agt:050:02). Make it ready, then assign it.');
  }
  const refused = parentRef ? () => notFound(parentRef) : input.appRef ? () => appNotFound(input.appRef as string) : () => notFound(input.parentTaskRef!.trim());
  // #4793 (Holger, 2026-11-21): a missing source raises no warning. The code stays on the closed list and in RECORDED_TASK_WARNING_CODES so history already recorded with it still reads (cor:agt:110:01).
  const warn: TaskWarningCode[] = [];
  // #2162: a task created straight onto a worker takes that worker's per-worker lock, before any row.
  const lockedAssignee = await partyWorkerForLock(ctx, app.id, input.assignee);
  return {
    input, parentRef, parentTaskId, app, actor, priority, title, description, source, tags, references, externalId, isProject,
    startBy, finishBy, closeSessionWhenDone, finishWithChild, endConditions, status, warn, lockedAssignee, refused,
  };
}

/**
 * #4997 (hrn:node:hadronmemory.com:specs:cor:agt:050:01 Project marker, Proposed): `project: true` makes a top-level task
 * AND marks it, so a caller who says a task is a project gets one; `isProject` marks any task (under a parent or under
 * AT0); without either the marker is false. `isProject: false` with `project: true` is a contradiction and is refused.
 * Who may set it: whoever may create the task (cor:agt:050:06, :07); it has no gate of its own.
 */
function resolveProjectMarker(project: unknown, isProject: unknown): boolean {
  if (isProject != null && typeof isProject !== 'boolean') throw badInput('isProject must be a boolean.');
  if (project === true && isProject === false) {
    throw badInput('project: true makes a project, so it cannot be combined with isProject: false.');
  }
  return isProject ?? project === true;
}

/**
 * #4997 (cor:agt:050:02, What a clone does): a clone keeps the source's marker unless the call overrides it, as it may any
 * copied field. `isProject` sets it outright; an explicit `project` override (true or false) says whether the clone is a
 * project; the two may not contradict. Leaving both out copies the source's marker, whatever parent the clone gets.
 */
function cloneProjectMarker(ov: CloneInput, sourceMarked: boolean): boolean {
  if (ov.isProject == null && ov.project == null) return sourceMarked;
  if (ov.isProject == null) return ov.project === true;
  return resolveProjectMarker(ov.project, ov.isProject);
}

/**
 * The inputs that name OTHER entities (owner, assignee, excluded workers). Resolved only after the caller is
 * authorized — for a child task, under the parent's row lock — so a caller who may not create here learns nothing
 * from which of them would be refused.
 */
async function resolveCreateParties(tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, p: PreparedCreate) {
  const { input, actor, parentRef } = p;
  const { clone } = p;
  let requirements: Prisma.InputJsonObject | null;
  if (clone && clone.requirements !== undefined) {
    // #2646: copied values still pass the create gates (cor:agt:050:02): a model group removed since the source was made
    // is refused as a plain create refuses it. A removed excluded worker is held by the database reference fence.
    requirements = (clone.requirements as Prisma.InputJsonObject | null) ?? null;
    const groups = (k: string) => (Array.isArray(requirements?.[k]) ? (requirements![k] as string[]) : []);
    await refuseUnknownModelGroups(txCtx, app, [...groups('modelGroupIn'), ...groups('modelGroupNotIn')]);
  } else {
    requirements = await normalizeRequirements(txCtx, app, input.requirements);
  }
  // #4291: the run settings, judged against the requirements as they will be stored. A clone copies none.
  const runSettings = runSettingsChecked(() => validateTaskRunSettings(input.runSettings, requirements as Record<string, never> | null));
  let owner: TaskParty = actorParty(actor);
  if (input.owner) {
    // #1757 (cor:agt:050:01, Holger team chat #8183): a root task's
    // creator — any participant, worker or person — may name its owner,
    // so long as the named party participates in the App too. A ref that
    // names nobody, a non-participant or another App's worker is
    // TASK_OWNER_INVALID — the same refusal either way. A child task's
    // owner is its parent's assignee, so naming anybody but yourself is
    // TASK_CHILD_OWNER_MISMATCH, valid ref or not (no oracle).
    let named: TaskParty | null = null;
    try {
      named = await resolveParty(txCtx, app, input.owner, 'TASK_OWNER_INVALID');
    } catch (e) {
      if (!parentRef || !(e instanceof GraphQLError && e.extensions?.code === 'TASK_OWNER_INVALID')) throw e;
    }
    if (!named || !sameParty(named, owner)) {
      if (parentRef) {
        throw taskError('TASK_CHILD_OWNER_MISMATCH', "A child task is owned by the parent's assignee who creates it; it cannot name another owner.");
      }
      owner = named as TaskParty;
    }
  }
  const assignee = input.assignee ? await resolveParty(txCtx, app, input.assignee, 'TASK_ASSIGNEE_INVALID') : null;
  // #2420 (cor:agt:050:28): a creator sets properties only when it is one of their writers for THIS new task (its
  // owner, someone above the owner, a manager, or the assignee it names); any other creator gets the task made
  // without them, never a refusal, and the value is not even judged (nothing to learn from its validation).
  let properties: Prisma.InputJsonObject | null = null;
  if (input.properties !== undefined && input.properties !== null
    && await mayWriteProperties(tx, txCtx, app, actor, {
      ownerWorkerId: owner.workerId ?? null, ownerUserId: owner.userId ?? null,
      assigneeWorkerId: assignee?.workerId ?? null, assigneeUserId: assignee?.userId ?? null,
    })) {
    if (clone?.propertiesCopied) {
      // #2646: a clone only copies them, so a value the team's schema now refuses is left out, never a refusal.
      try {
        properties = normalizeTaskProperties(input.properties);
        await checkAgainstTeamSchema(tx, txCtx, app.id, properties);
      } catch (e) {
        if (!(e instanceof GraphQLError)) throw e;
        properties = null;
      }
    } else {
      properties = normalizeTaskProperties(input.properties);
      await checkAgainstTeamSchema(tx, txCtx, app.id, properties);
    }
  }
  return { requirements, runSettings, owner, assignee, properties };
}

/**
 * The write of one prepared create inside its transaction: the parent gate on the locked parent, the parties, the
 * row and its events ({@link insertTask}), the priority authority and blocker links, and the finish-by check, in
 * that order. `withinCall` (#2653) names the tasks of the same createAgentTasks call that already exist (this one
 * and those before it in the list), given this task's new id, so they are linked here with its other blockers.
 * `namesCallBlockers` (#2653) says the task names blockers by position at all: the authority to name them is judged
 * here, in its own write, even when every position it names is later and its link waits for that task to exist.
 */
async function applyTaskCreate(
  tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, p: PreparedCreate,
  withinCall: (selfId: string) => string[] = () => [], namesCallBlockers = false, deferMatchBlockerCheck = false,
): Promise<{ id: string; queued: boolean; row: TaskRow }> {
  const { input, actor, parentRef, parentTaskId } = p;
  if (parentRef) {
    // Lock the parent so its assignee and status can't move under us,
    // then authorize against the locked row — the one assignee check.
    const parent = await lockTask(tx, parentTaskId!);
    if (!parent || parent.appId !== app.id) throw notFound(parentRef);
    if (!isAssignee(actor, parent)) {
      throw notAssignee(actor, "Only the parent task's assignee creates its child tasks.", { taskId: parentRef });
    }
    // #4494: only a PR build task (one carrying a pull_request reference) gets the review-seat remedy; any other ended parent keeps the generic refusal.
    const isPrBuild = storedTaskReferences(parent.references).some(r => r.kind === 'pull_request');
    refuseEnded(parent, isPrBuild ? `A child task cannot be created under an ended build task. If it was meant as a review seat, ${SEAT_RECEIPT_REMEDY.charAt(0).toLowerCase()}${SEAT_RECEIPT_REMEDY.slice(1)}` : undefined);
  }
  if (p.clone) {
    // The source is revalidated under the write: one that is gone refuses like an unknown task, never a foreign-key error.
    const src = await tx.agentTask.findUnique({ where: { id: p.clone.sourceId }, select: { appId: true } });
    if (!src || src.appId !== app.id) throw notFound(p.clone.sourceId);
  }
  const { requirements, runSettings, owner, assignee, properties } = await resolveCreateParties(tx, txCtx, app, p);
  if (assignee?.workerId && assignee.workerId !== p.lockedAssignee) {
    throw taskError('TASK_CONFLICT', 'The assignee named changed while this write waited; try again.');
  }
  await refuseResettingAssignee(tx, app.id, assignee?.workerId);
  await assigneeAdvice(tx, app.id, assignee, null, p.warn);
  // #2646: a copied priority is kept only for a caller who may set it (as the owner of this clone, or above); for anyone
  // else it is left unset, never refused. A priority the caller NAMED is judged in applyTaskCreateBlockers, as on a create.
  const keepPriority = !p.clone?.priorityCopied
    || (await mayDirectTask(tx, txCtx, app, actor, { ownerWorkerId: owner.workerId ?? null, ownerUserId: owner.userId ?? null }));
  const made = await insertTask(tx, {
    app, parentId: parentTaskId, project: input.project === true, isProject: p.isProject, title: p.title, description: p.description, source: p.source,
    externalId: p.externalId, tags: p.tags, references: p.references, startBy: p.startBy, finishBy: p.finishBy,
    closeSessionWhenDone: p.closeSessionWhenDone, finishWithChild: p.finishWithChild, endConditions: p.endConditions, requirements, runSettings, properties, owner, assignee, status: p.status, priority: keepPriority ? p.priority : undefined, clonedFromId: p.clone?.sourceId ?? null,
    created: createdStamp(txCtx), assigned: assignedStamp(txCtx, new Date()), evActor: eventActor(txCtx.userId), matchPending: input.match === true,
  });
  const row = await tx.agentTask.findUniqueOrThrow({ where: { id: made.id } });
  await applyTaskCreateBlockers(tx, txCtx, app, p, row, withinCall(row.id), namesCallBlockers);
  // A match-now create refuses actual open blockers inside the same transaction.
  if (!deferMatchBlockerCheck && input.match && (await tx.agentTask.findUniqueOrThrow({ where: { id: made.id } })).blocked) {
    throw badInput('A blocked task cannot be matched now.');
  }
  await checkFinishByAtDbClock(tx, p.finishBy, p.startBy);
  // #4113 (cor:agt:050:02, cor:agt:120): a create that names an externalId AND whose assignee is the caller IS the claim,
  // and is created started (see startOwnClaim). A batch defers it until its second pass has linked the forward blockers.
  if (!deferMatchBlockerCheck) {
    const started = await startOwnClaim(tx, txCtx, app, p, assignee, made.id);
    if (started) return { ...made, row: started };
  }
  return { ...made, row };
}

/**
 * #4113 (cor:agt:050:02, cor:agt:120): a create that names an externalId AND whose assignee is the caller IS the claim, and a
 * claim is created started: one write, so no create-then-start window and no not-started alarm (050:14). A claim for
 * another assignee stays pending (050:08 governs it), as does one with an open blocker (startAgentTask refuses a
 * blocked task, so a started one would break its own rule). Judged after ALL the task's blockers link, on the row's own
 * flag, so a batch calls it after the second pass: a started task takes no later blocker link. Null when not a claim.
 */
async function startOwnClaim(
  tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, p: PreparedCreate, assignee: TaskParty | null, taskId: string,
): Promise<TaskRow | null> {
  if (p.externalId === null || p.status !== 'pending' || !assignee || !sameParty(assignee, actorParty(p.actor))) return null;
  const fresh = await tx.agentTask.findUniqueOrThrow({ where: { id: taskId } });
  if (fresh.blocked || fresh.status !== 'pending') return null;
  await tx.agentTask.update({
    where: { id: taskId },
    data: { status: 'started', startedAt: new Date(), ...updatedStamp(txCtx) },
  });
  await appendTaskEvent(tx, { appId: app.id, taskId, actor: eventActor(txCtx.userId), event: { type: 'task.started' } });
  return startedWithAppliedSettings(tx, taskId);
}

/**
 * #2644: naming priority or blockers at creation needs the assigner authority on the new task; then each blocker is
 * linked through the one link door, which re-checks that authority per link. `withinCall` (#2653) are tasks of the
 * same createAgentTasks call, by id.
 */
async function applyTaskCreateBlockers(
  tx: Prisma.TransactionClient, txCtx: Context, app: TaskApp, p: PreparedCreate, row: TaskRow, withinCall: readonly string[],
  namesCallBlockers: boolean,
): Promise<void> {
  if ((p.input.priority !== undefined && !p.clone?.priorityCopied) || p.input.blockedBy !== undefined || namesCallBlockers) {
    await requireTaskDirection(tx, txCtx, app, p.actor, row);
  }
  for (const ref of [...new Set([...(p.input.blockedBy ?? []), ...withinCall])]) {
    await changeTaskBlockerInTx(tx, txCtx, app, p.actor, row, ref, 'add');
  }
}

/** What a committed create does next: start the assignee it names (#1709) and file its warnings (#2198). */
async function afterTaskCreate(
  ctx: Context, info: Pick<GraphQLResolveInfo, 'path'> | undefined, taskId: string, warn: TaskWarningCode[], startItsAssignee: boolean, family?: string,
) {
  const created = await ctx.db.agentTask.findUniqueOrThrow({ where: { id: taskId } });
  // #1709 (cor:agt:070:08): `startItsAssignee` is true when the create NAMED its assignee, or a distinct-batch match chose a
  // worker with no open session (`needsHostStart`). #3815 (ruling 0265 V16-V19): any other matcher-chosen assignee is started
  // by the matcher's own rule (a host start only for a worker with no open session). #4237: `launchAssignee` applies that same
  // no-open-session rule (V16) to a named, hand or reassigned start, so a quiet open session is reached, never started over. `matchTaskNow` runs after the create transaction commits, so `created` below already carries its assignee.
  if (startItsAssignee) await launchAssignee(ctx.db, created, family);
  await emitTaskWarnings(ctx, info, created.appId, { codes: warn, taskId: created.id });
  return created;
}

/** #2653: a refusal about one task of a createAgentTasks call names that task's 1-based position in the list. */
function atPosition(e: unknown, position: number): unknown {
  if (!(e instanceof GraphQLError)) return e;
  return new GraphQLError(e.message, { extensions: { ...e.extensions, position } });
}

/** #2653: one task of a createAgentTasks call. */
type CreateBatchItem = { task: CreateInput; blockedByPositions?: number[] | null };

export const agentTaskMutations = {
  /** #3449: root-task creator authority, re-judged under the App's anchors before recording. */
  recordAppAction: async (_: unknown, args: { appRef: string; code: string; taskRef?: string | null; payload?: unknown }, ctx: Context) => {
    const { app, actor } = await resolveParticipatedApp(ctx, args.appRef);
    requireWritable(ctx, app);
    requireAppActionCode(app.urn, args.code);
    const payload = args.payload === undefined ? {} : args.payload;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw badInput('payload must be a JSON object of at most 4096 bytes.');
    let serialized: string;
    try {
      serialized = JSON.stringify(payload, (key, value) => {
        // PostgreSQL jsonb cannot represent NUL or an unpaired surrogate in a key/string.
        if (hasUnstorableJsonText(key) || (typeof value === 'string' && hasUnstorableJsonText(value))) throw new Error('Unstorable JSON text');
        return value;
      });
    } catch { throw badInput('payload must be a JSON object of at most 4096 bytes.'); }
    if (Buffer.byteLength(serialized, 'utf8') > 4096) throw badInput('payload must be a JSON object of at most 4096 bytes.');
    const value = JSON.parse(serialized) as Prisma.InputJsonObject;
    assertNoReservedJsonKey({ payload: value }); // #5733: after the App gate, before the event is written
    const eventId = await inTaskWriteTx(ctx, app, actor, () => appNotFound(args.appRef), async (tx, txCtx, fresh) => {
      requireAppActionCode(fresh.urn, args.code);
      let taskId: string | null = null;
      if (args.taskRef != null) {
        const id = await resolveTaskRef(txCtx, args.taskRef, fresh.id);
        const task = id ? await tx.agentTask.findFirst({ where: { id, appId: fresh.id }, select: { id: true } }) : null;
        if (!task) throw notFound(args.taskRef);
        taskId = task.id;
      }
      return appendAppActionEvent(tx, {
        appId: fresh.id, taskId, code: args.code, payload: value,
        actor: eventActor(txCtx.userId),
      });
    });
    const action = await resolveActionAnswer(ctx, app.id, args.code, currentActor().agentId);
    return { eventId, action };
  },

  /** #2645: Proposed cor:agt:050:09 Editing. The assignment gate and transaction are the only write door. */
  updateAgentTask: async (_: unknown, { taskRef: taskId, input, instruction }: { taskRef: string; input: Record<string, unknown>; instruction?: ActInstruction | null }, ctx: Context) =>
    mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      // #2420 (cor:agt:050:28) and #3441 (ruling 0233, cor:agt:050:01 / :09): the task's assignee may write its
      // `properties` and its `references` and nothing else; a patch that names any other field needs the
      // cor:agt:050:09 set, and is refused whole.
      const named = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
      const assigneeWrites = named.length > 0 && named.every(k => k === 'properties' || k === 'references') && isAssignee(actor, task);
      if (!assigneeWrites && !(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, edits it; its assignee may write only its properties and references.", { taskId });
      }
      refuseEnded(task);
      if (!input || typeof input !== 'object' || Array.isArray(input) || named.some(k => k !== 'properties' && !(TASK_EDIT_FIELDS as readonly string[]).includes(k))) {
        throw badInput('Name only editable task fields; source and lifecycle fields are fixed.');
      }
      const data: Prisma.AgentTaskUpdateInput = {};
      const fields: TaskEditField[] = [];
      // #2420: omitted leaves the value, an object replaces the whole of it, null clears it (and skips the schema).
      let propertiesChange: { from: PropertiesFingerprint | null; to: PropertiesFingerprint | null } | null = null;
      if (input.properties !== undefined) {
        const next = input.properties === null ? null : normalizeTaskProperties(input.properties);
        if (next !== null) await checkAgainstTeamSchema(tx, txCtx, app.id, next);
        if (!isDeepStrictEqual(task.properties, next)) {
          Object.assign(data, { properties: next === null ? Prisma.DbNull : next });
          propertiesChange = {
            from: task.properties === null ? null : propertiesFingerprint(task.properties),
            to: next === null ? null : propertiesFingerprint(next),
          };
        }
      }
      // #2648 (LOCAL P2-1 at 2c7474dc): a call that NAMES finishBy or startBy sets it (cor:agt:050:14, "a call that
      // sets the finish-by time"), even when the value equals the stored one; it is judged below, before the no-op.
      let namedFinishBy: Date | null | undefined;
      let namedStartBy: Date | null | undefined;
      for (const field of TASK_EDIT_FIELDS) {
        if (!Object.hasOwn(input, field)) continue;
        let value: unknown;
        switch (field) {
          case 'title': value = normalizeTitle(input.title as string); break;
          case 'description': value = optionalText(input.description as string | null, TASK_DESCRIPTION_MAX, 'description'); break;
          case 'tags': value = normalizeTags(input.tags as string[] | null); break;
          case 'requirements':
            value = await normalizeRequirements(txCtx, app, input.requirements as RequirementsInput | null);
            // #4291: the task's stored run settings must still satisfy the requirements it would now hold.
            runSettingsChecked(() => checkRunSettingsAgainst(taskRunSettingsOf(task), value as Record<string, never> | null));
            break;
          case 'startBy': value = input.startBy === '' ? null : parseStartBy(input.startBy); break;
          case 'finishBy': value = input.finishBy === '' ? null : parseFinishBy(input.finishBy); break;
          case 'closeSessionWhenDone':
            if (input.closeSessionWhenDone != null && typeof input.closeSessionWhenDone !== 'boolean') throw badInput('closeSessionWhenDone must be a boolean.');
            value = input.closeSessionWhenDone ?? false; break;
          // #5910: an edit through the cor:agt:050:09 gate above; never part of an assignee's properties-only write.
          case 'finishWithChild': value = finishWithChildInput(input.finishWithChild); break;
          // #4856: an edit through the same gate; the assignee alone never states its own end condition.
          case 'endConditions': value = endConditionsInput(input.endConditions); break;
          // #2649 (cor:agt:050:09): a named list replaces the whole list, order kept; null or [] clears it.
          case 'references': value = taskReferencesInput(input.references); break;
        }
        if (field === 'finishBy') namedFinishBy = value as Date | null;
        if (field === 'startBy') namedStartBy = value as Date | null;
        if (isDeepStrictEqual(task[field], value)) continue;
        fields.push(field);
        Object.assign(data, { [field]: field === 'requirements' && value === null ? Prisma.DbNull : value });
      }
      const setsFinishBy = namedFinishBy !== undefined;
      const setsStartBy = namedStartBy !== undefined;
      // #2648: judged on the values the task would hold, against the database clock after all authority/task waits,
      // before the no-op return and the write, so a refused call changes nothing.
      if (setsFinishBy || setsStartBy) {
        const [{ at: judgedAt }] = await tx.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp() AS at`;
        checkFinishBy({
          finishBy: setsFinishBy ? namedFinishBy! : task.finishBy,
          startBy: setsStartBy ? namedStartBy! : task.startBy,
          setsFinishBy, setsStartBy, now: judgedAt,
        });
      }
      if (fields.length === 0 && !propertiesChange) return;
      // The episode identity is a deciding time after all authority/task waits, not transaction-start now().
      const [{ at }] = await tx.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp() AS at`;
      await tx.agentTask.update({ where: { id: task.id }, data: { ...data, ...updatedStamp(ctx) } });
      if (fields.length > 0) {
        await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(ctx.userId), event: { type: 'task.edited', fields }, createdAt: at });
      }
      if (propertiesChange) {
        await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(ctx.userId), event: { type: 'task.properties-changed', ...propertiesChange }, createdAt: at });
      }
      await recordInstructedManagerAct(tx, app.id, actor, 'task.update', { taskId: task.id });
    }, {}, instruction),
  setAgentTaskPriority: async (_: unknown, { taskRef: taskId, priority, instruction }: { taskRef: string; priority: number; instruction?: ActInstruction | null }, ctx: Context) => {
    const value = taskPriority(priority);
    const task = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      await setTaskPriorityInTx(tx, txCtx, app, actor, task, value);
      // #3323 (acceptance 6): a no-op writes no instructed-act record. The door's own event stays as it was.
      if (task.priority !== value) await recordInstructedManagerAct(tx, app.id, actor, 'task.priority', { taskId: task.id });
    }, {}, instruction);
    await matchAfterChange(ctx.db, task.appId);
    return ctx.db.agentTask.findUniqueOrThrow({ where: { id: task.id } });
  },
  addAgentTaskBlocker: async (_: unknown, { taskRef: taskId, blockerTaskRef: blockerTaskId, instruction }: { taskRef: string; blockerTaskRef: string; instruction?: ActInstruction | null }, ctx: Context) => {
    const task = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (await changeTaskBlockerInTx(tx, txCtx, app, actor, task, blockerTaskId, 'add')) {
        await recordInstructedManagerAct(tx, app.id, actor, 'task.blocker-add', { taskId: task.id });
      }
    }, { taskGraph: 'exclusive' }, instruction);
    return ctx.db.agentTask.findUniqueOrThrow({ where: { id: task.id } });
  },
  removeAgentTaskBlocker: async (_: unknown, { taskRef: taskId, blockerTaskRef: blockerTaskId, instruction }: { taskRef: string; blockerTaskRef: string; instruction?: ActInstruction | null }, ctx: Context) => {
    const task = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (await changeTaskBlockerInTx(tx, txCtx, app, actor, task, blockerTaskId, 'remove')) {
        await recordInstructedManagerAct(tx, app.id, actor, 'task.blocker-remove', { taskId: task.id });
      }
    }, { taskGraph: 'exclusive' }, instruction);
    await matchAfterChange(ctx.db, task.appId);
    return ctx.db.agentTask.findUniqueOrThrow({ where: { id: task.id } });
  },
  /**
   * Create a task (cor:agt:050:06 root, :07 child). A root task: any App
   * participant; its owner defaults to the creator, and the creator may name
   * any other participating worker or person as owner (cor:agt:050:01, Holger
   * team chat #8183; #1757). A child task: only the parent's assignee, who
   * owns it, and naming another owner is refused TASK_CHILD_OWNER_MISMATCH;
   * not under an ended parent (TASK_ENDED, 050:07 open question; #1705
   * interim).
   */
  createAgentTask: async (_: unknown, { input, instruction }: { input: CreateInput; instruction?: ActInstruction | null }, ctx: Context, info?: GraphQLResolveInfo) => {
    // #5810 (cor:agt:070:07): an App key is never admitted here (the actor needs a user), so its call is a refusal, recorded as a `task_write` use.
    const createKey = appKeyCaller(ctx);
    const p = createKey
      ? await recordedKeyCall(ctx.db as PrismaClient, createKey, 'task_write', () => prepareTaskCreate(ctx, input), null)
      : await prepareTaskCreate(ctx, input);
    // #3323: the direction arm a create may need (naming its priority, blockers or properties for another owner).
    p.actor = withInstruction(p.actor, instruction);
    const made = await inTaskWriteTx(ctx, p.app, p.actor, p.refused, async (tx, txCtx, app) => {
      const created = await applyTaskCreate(tx, txCtx, app, p);
      await recordInstructedManagerAct(tx, app.id, p.actor, 'task.create', { taskId: created.id });
      return created;
    }, { lockWorkerIds: [p.lockedAssignee], taskGraph: input.blockedBy?.length ? 'exclusive' : 'shared' });
    // #1707 (cor:agt:060:06): a queued task is matched now, after its create
    // committed; the returned task shows the assignee when one was free.
    // #3816 (V22): a failed match's candidates ride this answer only; they are never stored.
    const skipped = input.match ? await matchTaskNow(ctx.db, made.id, new Date()) : null;
    if (!input.match && made.queued) await matchAfterChange(ctx.db, p.app.id);
    const created = await afterTaskCreate(ctx, info, made.id, p.warn, made.row.assigneeWorkerId != null);
    // #2694 (cor:agt:020:11 r3): creating a task is the one task write outside `mutateTask`; same rule as there.
    if (p.actor.kind === 'worker' && ctx.sessionId) await touchSessionIfLive(ctx.db as never, ctx.sessionId, p.actor.workerId);
    return skipped ? Object.assign(created, { matchSkipped: skipped }) : created;
  },

  /**
   * #2653 (cor:agt:050:06 "Creating several at once", ruling 0011 A): create 1 to {@link TASK_BATCH_MAX} tasks in the
   * App `appRef`, all or none, in ONE transaction. Each task is judged exactly as createAgentTask judges it alone (the
   * shared prepare/apply above); the first refusal refuses the call and carries `extensions.position`, the 1-based
   * position of the task that caused it. Positions are judged item-first, in list order: each task's checks before
   * the write and then, inside the transaction, its whole write (parties, row, priority authority, its existing
   * blockers and its blockers earlier in the list, and its authority to name blockers by position at all), so a
   * refusal at task k is raised only after tasks 1..k-1 were written without one; last come the links to tasks LATER
   * in the list, in list order. A task names an
   * existing parent, never another task of the call; `blockedByPositions` names other tasks of the call as its
   * blockers (a self-block or a cycle is TASK_BLOCKER_CYCLE). Handles follow list order and a refused call spends none. Events are a single
   * create's, per task; ordinary matching, all launches and warnings run only after the commit (warnings filed per task under
   * `<responseKey>.<position>`). Not idempotent.
   *
   * LOCKS: the call holds the App's task graph EXCLUSIVE (every other task write in the App holds it shared, so the
   * call's parent and counter rows are taken with no task write of the App interleaved: two calls naming two parents
   * in opposite orders cannot deadlock), then every named worker's per-worker lock, then the parents in id order,
   * before the first insert.
   */
  createAgentTasks: async (
    _: unknown,
    { appRef, tasks, distinctAssignees }: { appRef: string; tasks: CreateBatchItem[]; distinctAssignees?: boolean | null },
    ctx: Context,
    info?: GraphQLResolveInfo,
  ) => {
    if (!Array.isArray(tasks) || tasks.length === 0) throw badInput('Name at least one task.');
    if (tasks.length > TASK_BATCH_MAX) {
      throw taskError('TASK_BATCH_TOO_LARGE', `One call creates at most ${TASK_BATCH_MAX} tasks; this one names ${tasks.length}.`, { max: TASK_BATCH_MAX });
    }
    const inApp = await resolveParticipatedApp(ctx, appRef);
    requireWritable(ctx, inApp.app);
    const prepared: PreparedCreate[] = [];
    const withinCall: number[][] = [];
    // Item-first (LOCAL P2 at 5c64cc3b): the first task whose checks before the write refuse stops the preparing, and
    // its refusal waits until every task before it has been written, so an earlier task's write refusal comes first.
    let refusedBeforeWrite: unknown = null;
    for (const [i, t] of tasks.entries()) {
      try {
        if (!t || typeof t !== 'object' || !t.task) throw badInput('Each item names its task.');
        const positions = [...new Set(t.blockedByPositions ?? [])];
        for (const n of positions) {
          if (!Number.isInteger(n) || n < 1 || n > tasks.length) {
            throw badInput(`blockedByPositions names a task of this call by its position, 1 to ${tasks.length}.`);
          }
        }
        prepared.push(await prepareTaskCreate(ctx, t.task, inApp));
        withinCall.push(positions);
      } catch (e) {
        refusedBeforeWrite = atPosition(e, i + 1);
        break;
      }
    }
    if (prepared.length === 0) throw refusedBeforeWrite;
    const distinct = distinctAssignees === true;
    const workerPool = new Set<string>();
    const matchedFamilies = new Map<string, string>();
    /** #3815: the distinct-batch matches whose worker has NO open session, the only ones the post-commit launch starts. */
    const matchedNeedStart = new Set<string>();
    const parents = [...new Set(prepared.map(p => p.parentTaskId).filter((id): id is string => id !== null))].sort();
    const made = await inTaskWriteTx(ctx, inApp.app, inApp.actor, () => appNotFound(appRef), async (tx, txCtx, app) => {
      for (const id of parents) await tx.$queryRaw`SELECT id FROM agent_tasks WHERE id = ${id} FOR UPDATE`;
      const out: Array<{ id: string; queued: boolean; row: TaskRow }> = [];
      // Each task's whole write, in list order, links the tasks of the call that already exist (itself and those
      // before it); only a link to a LATER task waits for the second pass, once that task exists.
      for (const [i, p] of prepared.entries()) {
        try {
          out.push(await applyTaskCreate(tx, txCtx, app, p,
            (selfId) => withinCall[i]!.filter(n => n <= i + 1).map(n => (n === i + 1 ? selfId : out[n - 1]!.id)),
            withinCall[i]!.length > 0, true));
        } catch (e) {
          throw atPosition(e, i + 1);
        }
      }
      // Every task before the refused one is written without a refusal: the refused task's comes next, before any
      // link to a later task (a link to the refused task or past it would name a task that does not exist).
      if (refusedBeforeWrite) throw refusedBeforeWrite;
      for (const [i, p] of prepared.entries()) {
        for (const n of withinCall[i]!.filter(n => n > i + 1)) {
          try {
            await changeTaskBlockerInTx(tx, txCtx, app, p.actor, out[i]!.row, out[n - 1]!.id, 'add');
          } catch (e) {
            throw atPosition(e, i + 1);
          }
        }
      }
      // #4113: a caller-own claim starts only now, once every link (backward and forward) has landed.
      for (const [i, p] of prepared.entries()) {
        const started = await startOwnClaim(tx, txCtx, app, p, assigneeOf(out[i]!.row), out[i]!.id);
        if (started) out[i] = { ...out[i]!, row: started };
      }
      // Match-now judges the final derived blocker state, including forward-position links.
      // A refusal rolls back the whole batch before any post-commit attempt or wake can run.
      for (const [i, p] of prepared.entries()) {
        if (p.input.match && (await tx.agentTask.findUniqueOrThrow({ where: { id: out[i]!.id } })).blocked) {
          throw atPosition(badInput('A blocked task cannot be matched now.'), i + 1);
        }
      }
      if (distinct) {
        // Reserve every named worker, including later list entries, before matching the first task.
        const excluded = new Set<string>();
        for (const [i, m] of out.entries()) {
          if (!m.row.assigneeWorkerId) continue;
          if (excluded.has(m.row.assigneeWorkerId)) throw atPosition(badInput('Distinct assignees cannot name the same worker twice.'), i + 1);
          excluded.add(m.row.assigneeWorkerId);
        }
        for (const [i, p] of prepared.entries()) {
          if (!p.input.match) continue;
          const outcome = await matchTaskNowInTx(tx, out[i]!.id, new Date(), excluded, workerPool);
          if ('reason' in outcome) throw taskError('TASK_MATCH_FAILED', 'A task of this distinct batch could not be matched.', { position: i + 1, reason: outcome.reason });
          excluded.add(outcome.workerId);
          matchedFamilies.set(out[i]!.id, outcome.family);
          if (outcome.needsHostStart) matchedNeedStart.add(out[i]!.id);
        }
      }
      return out;
    }, { lockWorkerIds: prepared.map(p => p.lockedAssignee), lockWorkerPool: distinct && prepared.some(p => p.input.match) ? workerPool : undefined, taskGraph: 'exclusive' });
    // Each requested match gets its single attempt in list order after the complete commit.
    // Ordinary failures mark only that task; distinct matching already completed atomically above (#3243).
    const matchErrors: unknown[] = [];
    for (const [i, m] of made.entries()) {
      if (distinct || !prepared[i]!.input.match) continue;
      try {
        await matchTaskNow(ctx.db, m.id, new Date());
      } catch (error) {
        // A committed sibling still owns its one attempt even when an earlier attempt throws.
        // Do not clear the throwing task's reservation: that could cause an automatic retry.
        matchErrors.push(error);
      }
    }
    if (matchErrors.length) throw matchErrors[0];
    if (made.some((m, i) => m.queued && !prepared[i]!.input.match)) await matchAfterChange(ctx.db, inApp.app.id);
    const key = info?.path?.key;
    const created = [];
    for (const [i, m] of made.entries()) {
      const at = typeof key === 'string' ? { path: { key: `${key}.${i + 1}`, prev: undefined, typename: undefined } } : undefined;
      created.push(await afterTaskCreate(ctx, at, m.id, prepared[i]!.warn, m.row.assigneeWorkerId != null || matchedNeedStart.has(m.id), matchedFamilies.get(m.id)));
    }
    if (inApp.actor.kind === 'worker' && ctx.sessionId) await touchSessionIfLive(ctx.db as never, ctx.sessionId, inApp.actor.workerId);
    return created;
  },

  /**
   * #2646 (cor:agt:050:02, What a clone does; Decided, ruling 0010): a clone is a create in the source's App with its
   * fields filled in from the source, linked to it. Whoever may read the source and create a task there may clone it,
   * whatever its status. Every create gate applies to the copied values (the parent, the root gate, properties,
   * priority); the source is never changed. An ended task never reopens: this makes a NEW task.
   */
  cloneAgentTask: async (_: unknown, { taskRef: taskId, input }: { taskRef: string; input?: CloneInput | null }, ctx: Context, info?: GraphQLResolveInfo) => {
    const readable = await loadReadableTask(ctx, taskId);
    // Unknown, unreadable and cross-App sources answer alike (#1577 posture): no existence oracle over task ids.
    if (!readable) throw notFound(taskId);
    const src = readable.task;
    if (src.handle === PROJECT_ZERO_HANDLE) throw badInput('AT0 is the reserved "No project" project and cannot be cloned.');
    const ov: CloneInput = input ?? {};
    const named = <K extends keyof CloneInput>(k: K): boolean => ov[k] !== undefined;
    // #4856 (gate ruling, issue comment 7353940207): only the source's owner chain sets or changes the stated end
    // conditions on a clone, as on update; anyone else who may clone (its assignee, say) keeps the source's by omission.
    // Asked here to refuse early, and again inside the write transaction (below), which decides.
    const cloneOverrideRefused = () => taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, sets the end conditions of its clone; leave endConditions out to keep the source's.", { taskId });
    if (ov.endConditions != null && !(await mayDirectTask(ctx.db as unknown as Prisma.TransactionClient, ctx, readable.app, readable.actor, src))) {
      throw cloneOverrideRefused();
    }
    // The parent: a parent the call names; else, when the call names none (parentTaskRef: null), a root; else the
    // source's own. A project stays a project, and a task under AT0 or under an ended parent goes under AT0.
    let parentTaskId: string | null = null;
    let project = false;
    if (ov.parentTaskRef) {
      parentTaskId = ov.parentTaskRef;
      project = ov.project === true;
    } else if (ov.parentTaskRef === null) {
      project = ov.project === true;
    } else if (!src.parentTaskId) {
      project = ov.project ?? true;
    } else if (ov.project === true) {
      // An explicit project override on a child source makes a top-level project, as on a plain create.
      project = true;
    } else {
      const parent = await ctx.db.agentTask.findUnique({ where: { id: src.parentTaskId }, select: { id: true, handle: true, status: true } });
      if (parent && parent.handle !== PROJECT_ZERO_HANDLE && !ENDED.includes(parent.status)) parentTaskId = parent.id;
      project = false;
    }
    const stored = storedTaskReferences(src.references).map(r => ({ kind: REFERENCE_KIND_TO_GQL[r.kind], target: r.target, label: r.label ?? null }));
    const createInput: CreateInput = {
      appRef: readable.app.id,
      parentTaskRef: parentTaskId,
      project,
      title: ov.title ?? src.title,
      description: named('description') ? ov.description : src.description,
      source: named('source') ? ov.source : src.source,
      tags: named('tags') ? ov.tags : src.tags,
      references: named('references') ? ov.references : stored,
      closeSessionWhenDone: ov.closeSessionWhenDone ?? src.closeSessionWhenDone,
      finishWithChild: ov.finishWithChild ?? src.finishWithChild,
      // #4856: left out or null keeps the source's conditions; a list (even empty) sets them.
      endConditions: ov.endConditions ?? storedEndConditions(src.endConditions).map(endConditionName),
      priority: ov.priority ?? src.priority,
      properties: named('properties') ? ov.properties : (src.properties ?? undefined),
      requirements: named('requirements') ? ov.requirements : undefined,
      owner: ov.owner, assignee: ov.assignee, status: ov.status, startBy: ov.startBy, finishBy: ov.finishBy,
    };
    const p = await prepareTaskCreate(ctx, createInput, undefined, { isProject: cloneProjectMarker(ov, src.isProject) });
    p.clone = {
      sourceId: src.id,
      priorityCopied: ov.priority == null,
      propertiesCopied: !named('properties'),
      requirements: named('requirements') ? undefined : ((src.requirements as Prisma.JsonValue | null) ?? null),
    };
    const made = await inTaskWriteTx(ctx, p.app, p.actor, p.refused, async (tx, txCtx, app) => {
      // #4856 (LOCAL delta F1): the override's authority is judged under the transaction's authority anchors and the
      // reportsTo graph lock, on the source's owner as it stands now, so a demotion or a chain change that lands after
      // the early check above refuses here instead of writing the clone.
      if (ov.endConditions != null) {
        const owner = await tx.agentTask.findUnique({ where: { id: src.id }, select: { ownerWorkerId: true, ownerUserId: true } });
        if (!owner || !(await mayDirectTask(tx, txCtx, app, readable.actor, owner))) throw cloneOverrideRefused();
      }
      return applyTaskCreate(tx, txCtx, app, p);
    }, { lockWorkerIds: [p.lockedAssignee], taskGraph: 'shared' });
    if (made.queued) await matchAfterChange(ctx.db, p.app.id);
    const created = await afterTaskCreate(ctx, info, made.id, p.warn, made.row.assigneeWorkerId != null);
    if (p.actor.kind === 'worker' && ctx.sessionId) await touchSessionIfLive(ctx.db as never, ctx.sessionId, p.actor.workerId);
    return created;
  },

  /**
   * Assign a task with no assignee — a queued task (pending) or a BACKLOG task
   * (cor:agt:050:09): the owner, whoever manages the App, or a worker the
   * owner reports to. Assigning a BACKLOG task moves it to pending
   * (cor:agt:050:02, #1754), writing `task.ready` beside `task.assigned`. A
   * task that already has an assignee is moved with `reassignAgentTask` instead.
   */
  assignAgentTask: async (
    _: unknown,
    { taskRef: taskId, assignee, closeSessionWhenDone, instruction }: { taskRef: string; assignee: NonNullable<PartyInput>; closeSessionWhenDone?: boolean | null; instruction?: ActInstruction | null },
    ctx: Context,
    info?: GraphQLResolveInfo,
  ) => {
    let party: TaskParty | null = null;
    const warn: TaskWarningCode[] = [];
    const assigned = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx, locked) => {
      if (!(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, assigns it.", { taskId });
      }
      refuseEnded(task);
      if (assigneeOf(task)) {
        throw taskError('TASK_INVALID_TRANSITION', 'This task already has an assignee; reassign it instead.', { taskId });
      }
      party ??= await resolveParty(txCtx, app, assignee, 'TASK_ASSIGNEE_INVALID');
      if (party.workerId && !locked.has(party.workerId)) {
        party = null;
        throw new AssigneeMoved();
      }
      await refuseResettingAssignee(tx, app.id, party.workerId);
      // #2022 (cor:agt:090:03): never to a worker a live stop signal covers.
      if (party.workerId) await refuseStoppedAssignee(tx, app.id, party.workerId, new Date(), task.id);
      await assigneeAdvice(tx, app.id, party, task.id, warn);
      const close = closeSessionWhenDone ?? task.closeSessionWhenDone;
      // #1754 (cor:agt:050:02): assigning a backlog task makes it ready work.
      // The write is a guarded updateMany on the consumed state (no assignee,
      // and the status the snapshot decided from) — the same discipline as the
      // matcher's assignment — so a state that moved under the write matches
      // no row and refuses typed instead of surfacing a CHECK violation.
      const fromBacklog = task.status === 'backlog';
      const n = await tx.agentTask.updateMany({
        where: {
          id: task.id, appId: app.id, assigneeWorkerId: null, assigneeUserId: null,
          status: fromBacklog ? 'backlog' : 'pending',
        },
        data: {
          ...partyColumns('assignee', party),
          matchPending: false, matchFailedAt: null, matchFailedReason: null,
          ...(fromBacklog ? { status: 'pending' as const } : {}),
          closeSessionWhenDone: close, ...assignedStamp(ctx, new Date()), ...updatedStamp(ctx),
        },
      });
      if (n.count === 0) {
        throw taskError('TASK_INVALID_TRANSITION', 'This task already has an assignee; reassign it instead.', { taskId });
      }
      const evActor = eventActor(ctx.userId);
      if (fromBacklog) {
        // The uniform left-the-backlog signal (#1790 review, Emerson P3-1):
        // make-ready writes task.ready, and so does assigning a backlog task.
        await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: evActor, event: { type: 'task.ready' } });
      }
      await appendTaskEvent(tx, {
        appId: app.id, taskId: task.id, actor: evActor,
        event: { type: 'task.assigned', assignee: party, closeSessionWhenDone: close },
      });
      await recordInstructedManagerAct(tx, app.id, actor, 'task.assign', { taskId: task.id });
    }, { workers: async (appId) => [await partyWorkerForLock(ctx, appId, assignee)] }, instruction);
    // #1709 (cor:agt:070:08): an assignment by hand starts a held worker with no open session through its host
    // (V16, Proposed in the rule; built by #4237).
    await launchAssignee(ctx.db, assigned);
    await emitTaskWarnings(ctx, info, assigned.appId, { codes: warn, taskId: assigned.id });
    return assigned;
  },

  /**
   * Park a queued task in the backlog (#1754, cor:agt:050:02): pending with no
   * assignee becomes BACKLOG — unassigned, never matched, never waited on, no
   * alarms. Whoever may assign a task may park it (cor:agt:050:09).
   */
  parkAgentTask: async (_: unknown, { taskRef: taskId, instruction }: { taskRef: string; instruction?: ActInstruction | null }, ctx: Context) =>
    mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (!(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, parks it in the backlog.", { taskId });
      }
      refuseEnded(task);
      if (task.status !== 'pending') {
        throw taskError('TASK_INVALID_TRANSITION', 'Only a pending task can be parked in the backlog.', { taskId, status: task.status });
      }
      if (assigneeOf(task)) {
        throw taskError('TASK_INVALID_TRANSITION', 'A backlog task has no assignee; this one is assigned (cor:agt:050:02).', { taskId });
      }
      // A guarded updateMany on the consumed state (#1790 review, Xylon P2-1):
      // the task row is locked (lockTask), and the write re-asserts what it
      // consumes, so a state that moved anyway matches no row and refuses
      // typed rather than surfacing a CHECK violation.
      const n = await tx.agentTask.updateMany({
        where: { id: task.id, appId: app.id, status: 'pending', assigneeWorkerId: null, assigneeUserId: null },
        data: { status: 'backlog', ...updatedStamp(ctx) },
      });
      if (n.count === 0) {
        throw taskError('TASK_INVALID_TRANSITION', 'Only a pending task with no assignee can be parked in the backlog.', { taskId });
      }
      await appendTaskEvent(tx, {
        appId: app.id, taskId: task.id, actor: eventActor(ctx.userId), event: { type: 'task.parked' },
      });
      await recordInstructedManagerAct(tx, app.id, actor, 'task.park', { taskId: task.id });
    }, {}, instruction),

  /**
   * Make a backlog task ready to be worked (#1754, cor:agt:050:02): BACKLOG
   * becomes pending and the task enters the queue. Whoever may assign a task
   * may make it ready (cor:agt:050:09).
   */
  makeAgentTaskReady: async (_: unknown, { taskRef: taskId, instruction }: { taskRef: string; instruction?: ActInstruction | null }, ctx: Context) => {
    const ready = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (!(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, makes a backlog task ready.", { taskId });
      }
      refuseEnded(task);
      if (task.status !== 'backlog') {
        throw taskError('TASK_INVALID_TRANSITION', 'Only a backlog task is made ready to be worked.', { taskId, status: task.status });
      }
      // A guarded updateMany on the consumed state (#1790 review, Xylon P2-1):
      // two concurrent make-ready calls cannot both append task.ready and
      // assignment.queued — the loser's update matches no row and refuses
      // typed, so the append-only stream never takes a duplicate pair.
      const n = await tx.agentTask.updateMany({
        where: { id: task.id, appId: app.id, status: 'backlog' },
        data: { status: 'pending', matchPending: false, matchFailedAt: null, matchFailedReason: null, ...updatedStamp(ctx) },
      });
      if (n.count === 0) {
        throw taskError('TASK_INVALID_TRANSITION', 'Only a backlog task is made ready to be worked.', { taskId });
      }
      const evActor = eventActor(ctx.userId);
      await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: evActor, event: { type: 'task.ready' } });
      // #1707: it enters the queue now, exactly like a task created ready —
      // and this event is the stall rule's queue-entry stamp for the new stint
      // (cor:agt:050:17; the unassignable episode starts here, not at creation).
      await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: evActor, event: { type: 'assignment.queued' } });
      await recordInstructedManagerAct(tx, app.id, actor, 'task.ready', { taskId: task.id });
    }, {}, instruction);
    // #1707 (cor:agt:060:06): a free worker may take it right away.
    await matchAfterChange(ctx.db, ready.appId);
    return ready;
  },

  /**
   * Move a task to a different assignee (cor:agt:050:09): its owner (ruled,
   * D-2026-10-07-004), or whoever manages the App (Proposed). A started task
   * stays started (050:02). The former assignee can no longer move it (050:08).
   */
  reassignAgentTask: async (
    _: unknown,
    { taskRef: taskId, assignee, closeSessionWhenDone, instruction }: { taskRef: string; assignee: NonNullable<PartyInput>; closeSessionWhenDone?: boolean | null; instruction?: ActInstruction | null },
    ctx: Context,
    info?: GraphQLResolveInfo,
  ) => {
    let party: TaskParty | null = null;
    const warn: TaskWarningCode[] = [];
    const reassigned = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx, locked) => {
      if (!(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, reassigns it.", { taskId });
      }
      refuseEnded(task);
      const from = assigneeOf(task);
      if (!from) {
        throw taskError('TASK_INVALID_TRANSITION', 'This task has no assignee yet; assign it instead.', { taskId });
      }
      party ??= await resolveParty(txCtx, app, assignee, 'TASK_ASSIGNEE_INVALID');
      if (party.workerId && !locked.has(party.workerId)) {
        party = null;
        throw new AssigneeMoved();
      }
      if (sameParty(from, party)) {
        throw taskError('TASK_INVALID_TRANSITION', 'The task is already assigned there.', { taskId });
      }
      // #2022 (cor:agt:090:03): never to a worker a live stop signal covers; moving it away is not refused.
      if (party.workerId) await refuseStoppedAssignee(tx, app.id, party.workerId, new Date(), task.id);
      await refuseResettingAssignee(tx, app.id, party.workerId);
      await assigneeAdvice(tx, app.id, party, task.id, warn);
      const close = closeSessionWhenDone ?? task.closeSessionWhenDone;
      await tx.agentTask.update({
        where: { id: task.id },
        data: { ...partyColumns('assignee', party), matchPending: false, matchFailedAt: null, matchFailedReason: null, closeSessionWhenDone: close, ...assignedStamp(ctx, new Date()), ...updatedStamp(ctx) },
      });
      await appendTaskEvent(tx, {
        appId: app.id, taskId: task.id, actor: eventActor(ctx.userId),
        event: { type: 'task.reassigned', from, to: party, closeSessionWhenDone: close },
      });
      // #4301: a started task shows the run it is on now, so the previous assignee's applied settings do not stay.
      if (task.status === 'started') await restampAppliedRunSettings(tx, task.id);
      // #4223 (cor:agt:050:10, Proposed; Peter, team chat #108497): a short-lived worker whose last open task moves
      // away is asked to end its session, as on a finish or a cancel. `task` is the row before the move, so its
      // assignee is the worker that lost it; that worker's per-worker lock is held (`assignee: true`).
      await requestSessionEnd(tx, { appId: app.id, task, actor: eventActor(ctx.userId), now: new Date(), cause: 'reassigned' });
      await recordInstructedManagerAct(tx, app.id, actor, 'task.reassign', { taskId: task.id });
    }, { assignee: true, workers: async (appId) => [await partyWorkerForLock(ctx, appId, assignee)] }, instruction);
    await launchAssignee(ctx.db, reassigned);
    await emitTaskWarnings(ctx, info, reassigned.appId, { codes: warn, taskId: reassigned.id });
    return reassigned;
  },

  /**
   * Start a task: the assignee only (cor:agt:050:08). Explicit start only —
   * 050:02's inferred start is an open question (#1705 interim).
   */
  startAgentTask: async (_: unknown, { taskRef: taskId }: { taskRef: string }, ctx: Context, info?: GraphQLResolveInfo) => {
    const warn: TaskWarningCode[] = [];
    const started = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (!isAssignee(actor, task)) {
        throw notAssignee(actor, "Only the task's assignee starts it.", { taskId });
      }
      refuseEnded(task);
      if (task.status !== 'pending') {
        throw taskError('TASK_INVALID_TRANSITION', 'This task has already started.', { taskId, status: task.status });
      }
      if (task.blocked) throw taskError('TASK_BLOCKED', 'This task has an open blocker.', { taskId });
      // #2162: unreachable while the claim requires no open task, and asserted here as a guard, not a path.
      await refuseResettingAssignee(tx, app.id, task.assigneeWorkerId);
      // #3267: advice, decided from the locked row in this transaction; starting still succeeds. A worker assignee
      // that already holds another STARTED task in this App, and a parent that has already ended.
      if (task.assigneeWorkerId && (await tx.agentTask.count({
        where: { appId: app.id, assigneeWorkerId: task.assigneeWorkerId, status: 'started' }, // this task is pending, so never counted
      })) > 0) warn.push('task.start.other-started');
      if (task.parentTaskId) {
        const parent = await tx.agentTask.findUnique({ where: { id: task.parentTaskId }, select: { status: true } });
        if (parent && ENDED.includes(parent.status)) warn.push('task.start.parent-ended');
      }
      await tx.agentTask.update({
        where: { id: task.id },
        data: { status: 'started', startedAt: new Date(), ...updatedStamp(ctx) },
      });
      await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(ctx.userId), event: { type: 'task.started' } });
      // #4291: the settings this run uses, read from the assignee's open session now, shown beside the task's own.
      await stampAppliedRunSettings(tx, task.id);
    }, { assignee: true });
    await emitTaskWarnings(ctx, info, started.appId, { codes: warn });
    return started;
  },

  /** Record progress on a started task: the assignee only (cor:agt:050:08). Carries no text (050:11). */
  recordAgentTaskProgress: async (_: unknown, { taskRef: taskId }: { taskRef: string }, ctx: Context, info?: GraphQLResolveInfo) => {
    const warn: TaskWarningCode[] = [];
    const recorded = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (!isAssignee(actor, task)) {
        throw notAssignee(actor, "Only the task's assignee records progress on it.", { taskId });
      }
      refuseEnded(task);
      if (task.status !== 'started') {
        throw taskError('TASK_INVALID_TRANSITION', 'Start the task before recording progress.', { taskId, status: task.status });
      }
      // #3267: advice from the locked row's children, in this transaction: it has children and none is still
      // unended (backlog, pending or started), so its own finish is probably due. Recording still succeeds.
      // ONE statement, so the decision reads one snapshot. A concurrent child create cannot split it anyway: lockTask
      // holds the parent row FOR UPDATE, and a child INSERT needs FOR KEY SHARE on that row through
      // agent_tasks_parent_task_id_fkey, which conflicts, so the insert waits for this transaction (#3297). Weakening
      // lockTask to FOR NO KEY UPDATE would remove that; resolvers.taskProgressChildren3297.test.ts pins it.
      const [kids] = await tx.$queryRaw<Array<{ total: bigint; unended: bigint }>>`
        SELECT count(*) AS total, count(*) FILTER (WHERE status NOT IN (${Prisma.join([...ENDED])})) AS unended
        FROM agent_tasks WHERE parent_task_id = ${task.id}`;
      if (kids!.total > 0n && kids!.unended === 0n) warn.push('task.progress.children-ended');
      await tx.agentTask.update({ where: { id: task.id }, data: { ...updatedStamp(ctx) } });
      await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(ctx.userId), event: { type: 'task.progress' } });
    });
    await emitTaskWarnings(ctx, info, recorded.appId, { codes: warn });
    return recorded;
  },

  /**
   * #6207 (hrn:node:hadronmemory.com:specs:cor:agt:050:15, exception "A task waiting on a gate"; Holger QEA A, QEB A, QEC B):
   * set, or renew, the waiting mark on a STARTED task. While it is set and not past its end, stall.no-progress skips the task
   * (cor:agt:060:07). The assignee, or whoever may assign the task (cor:agt:050:01); anyone else TASK_NOT_OWNER (S7). `until`
   * defaults to now plus the App's cap (`waitingMaxMinutes`); one later than the cap, or not in the future, is refused. A set
   * on a marked task replaces its reason and end. One `task.waiting.set` event naming the actor; never the reason text
   * (cor:agt:050:11).
   */
  setAgentTaskWaiting: async (
    _: unknown,
    { taskRef, reason, until }: { taskRef: string; reason: string; until?: Date | string | null },
    ctx: Context,
  ) => {
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (text.length < 1 || text.length > TASK_WAITING_REASON_MAX) {
      throw badInput(`reason is required: 1 to ${TASK_WAITING_REASON_MAX} characters, not blank.`);
    }
    const askedUntil = until == null ? null : new Date(until);
    if (askedUntil && Number.isNaN(askedUntil.getTime())) throw badInput('until is not a valid time.');
    return mutateTask(ctx, taskRef, async (tx, task, actor, app, txCtx) => {
      if (!isAssignee(actor, task) && !(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's assignee, or whoever may assign it, marks it waiting.", { taskId: task.id });
      }
      refuseEnded(task);
      if (task.status !== 'started') {
        throw taskError('TASK_INVALID_TRANSITION', 'Only a started task can be marked waiting.', { taskId: task.id, status: task.status });
      }
      const { waitingMaxMinutes } = effectiveWindows(
        await tx.agentTaskStallSchedule.findUnique({ where: { appId: app.id }, select: { waitingMaxMinutes: true } }),
      );
      const now = new Date();
      const cap = new Date(now.getTime() + waitingMaxMinutes * 60_000);
      if (askedUntil && (askedUntil.getTime() <= now.getTime() || askedUntil.getTime() > cap.getTime())) {
        throw badInput(
          `until must be in the future and no later than the App's cap of ${waitingMaxMinutes} minutes from now (waitingMaxMinutes); ` +
            'omit it for the cap, and set the mark again to renew it.',
        );
      }
      const end = askedUntil ?? cap;
      await tx.agentTask.update({ where: { id: task.id }, data: { waitingReason: text, waitingUntil: end, ...updatedStamp(ctx) } });
      await appendTaskEvent(tx, {
        appId: app.id, taskId: task.id, actor: eventActor(ctx.userId),
        event: { type: 'task.waiting.set', until: end, renewed: task.waitingReason != null },
      });
    });
  },

  /**
   * #6207: clear a task's waiting mark: the same setters as {@link setAgentTaskWaiting}. The no-progress window then counts
   * from this instant (`waitingEndedAt`), or from the mark's own end if that had already passed. Idempotent: a clear of an
   * unmarked task changes nothing and writes no event; otherwise one `task.waiting.cleared` event naming the actor.
   */
  clearAgentTaskWaiting: async (_: unknown, { taskRef }: { taskRef: string }, ctx: Context) =>
    mutateTask(ctx, taskRef, async (tx, task, actor, app, txCtx) => {
      if (!isAssignee(actor, task) && !(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's assignee, or whoever may assign it, clears its waiting mark.", { taskId: task.id });
      }
      if (task.waitingReason == null) return;
      const now = new Date();
      const ended = task.waitingUntil && task.waitingUntil.getTime() < now.getTime() ? task.waitingUntil : now;
      await tx.agentTask.update({
        where: { id: task.id },
        data: { waitingReason: null, waitingUntil: null, waitingEndedAt: ended, ...updatedStamp(ctx) },
      });
      await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(ctx.userId), event: { type: 'task.waiting.cleared' } });
    }),

  /** #2663 / hrn:node:hadronmemory.com:specs:cor:agt:050:30: assigners dispose a finished finding, never its result. */
  disposeAgentTaskFinding: async (
    _: unknown,
    args: { taskRef: string; findingId: string; disposition: unknown; reference?: unknown; instruction?: ActInstruction | null },
    ctx: Context,
  ) => mutateTask(ctx, args.taskRef, async (tx, task, actor, app, txCtx) => {
    if (!(await mayDirectTask(tx, txCtx, app, actor, task))) {
      throw taskError('TASK_NOT_OWNER', 'Only whoever may assign this task disposes its findings.', { taskId: task.id });
    }
    if (task.status !== 'finished') throw taskError('TASK_NOT_FINISHED', 'Only a finished task has findings to dispose.', { taskId: task.id }); // #5225: the resolved id, not the caller's ref
    if (!['fixed', 'accepted', 'deferred', 'rejected'].includes(args.disposition as string)) throw badInput('A disposition is fixed, accepted, deferred or rejected; it cannot be cleared.');
    const findings = (task.resultFindings ?? []) as TaskFinding[];
    if (!findings.some(f => f.id === args.findingId)) throw taskError('TASK_FINDING_NOT_FOUND', 'Finding not found.', { taskId: task.id }); // #5225: the resolved id, not the caller's ref
    const reference = args.reference == null ? null : taskReferencesInput([args.reference])[0];
    const dispositions = task.findingDispositions as unknown as { findingId: string; disposition: string; reference: TaskReference | null }[];
    const unchanged = dispositions.some(d => d.findingId === args.findingId && d.disposition === args.disposition && isDeepStrictEqual(d.reference, reference));
    const next = dispositions.filter(d => d.findingId !== args.findingId);
    next.push({ findingId: args.findingId, disposition: args.disposition as string, reference });
    next.sort((a, b) => findings.findIndex(f => f.id === a.findingId) - findings.findIndex(f => f.id === b.findingId));
    // mutateTask holds the task row: two dispositions cannot overwrite each other. The trigger derives the open IDs.
    await tx.agentTask.update({ where: { id: task.id }, data: { findingDispositions: next, ...updatedStamp(ctx) } });
    await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: eventActor(ctx.userId),
      event: { type: 'task.finding-disposed', findingId: args.findingId, disposition: args.disposition as 'fixed' | 'accepted' | 'deferred' | 'rejected' } });
    // #3323 (acceptance 6): the same disposition again is a no-op, and a no-op writes no record.
    if (!unchanged) await recordInstructedManagerAct(tx, app.id, actor, 'task.finding-dispose', { taskId: task.id });
  }, {}, args.instruction),

  /**
   * Finish a started task with its result: the assignee only (cor:agt:050:08).
   * Finishing without starting is refused (050:02 Proposed; #1705 interim).
   * #1709: with `closeSessionWhenDone`, the assignee is asked to end its session
   * (cor:agt:050:10, src/lib/hostOperations/sessionEnd.ts).
   */
  finishAgentTask: async (
    _: unknown,
    { taskRef: taskId, result }: { taskRef: string; result: { outcome: string; summary?: string | null; evidence?: string | null; findings?: unknown; workedFromRoleTaskRefs?: unknown } },
    ctx: Context,
    info?: GraphQLResolveInfo,
  ) => {
    // #5990 (cor:agt:070:07): these input refusals come before `mutateTask`, where a host key's refused write is recorded,
    // so they are recorded here. A refusal never reaches `mutateTask`, so one call stays one row.
    const judgeInput = async () => {
      const outcome = (result?.outcome ?? '').trim();
      if (!TASK_OUTCOME_PATTERN.test(outcome)) {
        throw badInput('outcome is one word (letters, digits, "_", "-" or "."; up to 64 characters), e.g. succeeded or failed.');
      }
      return {
        outcome,
        summary: optionalText(result?.summary, TASK_SUMMARY_MAX, 'summary'),
        evidence: optionalText(result?.evidence, TASK_EVIDENCE_MAX, 'evidence'),
        findings: finishFindings(result?.findings),
      };
    };
    const key = appKeyCaller(ctx);
    const { outcome, summary, evidence, findings } = key
      ? await recordedKeyCall(ctx.db as PrismaClient, key, 'task_write', judgeInput, null)
      : await judgeInput();
    const warn: TaskWarningCode[] = [];
    const finished = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (!isAssignee(actor, task)) {
        throw notAssignee(actor, "Only the task's assignee finishes it and sets its result.", { taskId });
      }
      refuseEnded(task);
      if (task.status !== 'started') {
        throw taskError('TASK_INVALID_TRANSITION', 'Start the task before finishing it.', { taskId, status: task.status });
      }
      // #4856: the end conditions the task's owner stated must hold; judged after the assignee, ended and started checks
      // and before any write, so a refusal leaves the task started and asks no session end.
      await refuseUnmetEndConditions(tx, task);
      // #5036: a PR review seat with no verdict at its assigned head is not finished; judged before any write.
      await refuseSeatFinishWithoutVerdict(tx, task, outcome);
      // #2652 (cor:agt:050:30): the team's closed outcome set, read now, before any write; no set keeps any one word.
      await checkOutcomeInTeamSet(tx, txCtx, app.id, outcome, (w) => TASK_OUTCOME_PATTERN.test(w));
      // #4414 (cor:agt:050:30): the role tasks followed, judged here, before any write, through the node read gate.
      const roleTaskRefs = await finishRoleTaskRefs(txCtx, result?.workedFromRoleTaskRefs);
      // #2198: finishing with open children still succeeds (as it always has); the response says so.
      if ((await tx.agentTask.count({ where: { parentTaskId: task.id, status: { in: OPEN } } })) > 0) warn.push('task.finish.open-children');
      await tx.agentTask.update({
        where: { id: task.id },
        data: {
          status: 'finished', finishedAt: new Date(),
          resultOutcome: outcome, resultSummary: summary, resultEvidence: evidence,
          ...(findings !== undefined ? { resultFindings: findings } : {}),
          ...(roleTaskRefs !== undefined ? { resultWorkedFromRoleTaskRefs: roleTaskRefs } : {}),
          ...updatedStamp(ctx),
        },
      });
      await appendTaskEvent(tx, {
        appId: app.id, taskId: task.id, actor: eventActor(ctx.userId), event: { type: 'task.finished', outcome, ...(findings !== undefined ? { findingCounts: countFindings(findings) } : {}) },
      });
      // #5910 (cor:agt:050:08 exception): a parent marked finishWithChild whose direct children are now all finished is
      // finished by the platform in THIS transaction, and so on up while each parent carries the flag.
      await finishParentsWithChildren(tx, {
        appId: app.id, parentTaskId: task.parentTaskId, txCtx,
        last: { id: task.id, handle: task.handle, resultOutcome: outcome, resultSummary: summary, resultEvidence: evidence },
      });
      // #1709 (cor:agt:050:10): ask the assignee to end its session when the task says so.
      const ending = await requestSessionEnd(tx, { appId: app.id, task, actor: eventActor(ctx.userId), now: new Date() });
      // #2162 (cor:agt:050:27): or reset its context, when its Agent asks for that and no session end was asked (R119).
      await requestContextResetSafely(tx, {
        appId: app.id, task, wasStarted: true, sessionEndRequested: ending !== null, actor: eventActor(ctx.userId), now: new Date(),
      });
    }, { assignee: true });
    // #1707: a worker may have freed up (cor:agt:060:06).
    await matchAfterChange(ctx.db, finished.appId);
    await emitTaskWarnings(ctx, info, finished.appId, { codes: warn, taskId: finished.id });
    return finished;
  },

  /**
   * Cancel a pending, started or backlog task: its owner, or whoever manages
   * the App (cor:agt:050:09, Proposed; backlog directly, Holger team chat #8150).
   */
  cancelAgentTask: async (_: unknown, { taskRef: taskId, instruction }: { taskRef: string; instruction?: ActInstruction | null }, ctx: Context, info?: GraphQLResolveInfo) => {
    const warn: TaskWarningCode[] = [];
    const cancelled = await mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (!(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, cancels it.", { taskId });
      }
      refuseEnded(task);
      const openChildCount = await tx.agentTask.count({ where: { parentTaskId: task.id, status: { in: OPEN } } });
      // #2607: cancelling with open children still succeeds; it does not end them, and the response says so.
      if (openChildCount > 0) warn.push('task.cancel.open-children');
      await tx.agentTask.update({
        where: { id: task.id },
        data: { status: 'cancelled', cancelledAt: new Date(), matchPending: false, matchFailedAt: null, matchFailedReason: null, ...updatedStamp(ctx) },
      });
      await appendTaskEvent(tx, {
        appId: app.id, taskId: task.id, actor: eventActor(ctx.userId),
        event: { type: 'task.cancelled', fromStatus: task.status as 'backlog' | 'pending' | 'started', openChildCount },
      });
      // #1709 (cor:agt:050:10): cancelling asks the assignee to end its session too.
      const ending = await requestSessionEnd(tx, { appId: app.id, task, actor: eventActor(ctx.userId), now: new Date() });
      // #2162 (cor:agt:050:27, R117): a started-then-cancelled task resets too; one never started requests none.
      await requestContextResetSafely(tx, {
        appId: app.id, task, wasStarted: task.status === 'started', sessionEndRequested: ending !== null,
        actor: eventActor(ctx.userId), now: new Date(),
      });
      await recordInstructedManagerAct(tx, app.id, actor, 'task.cancel', { taskId: task.id });
    }, { assignee: true }, instruction);
    // #1707: a worker may have freed up (cor:agt:060:06).
    await matchAfterChange(ctx.db, cancelled.appId);
    await emitTaskWarnings(ctx, info, cancelled.appId, { codes: warn, taskId: cancelled.id });
    return cancelled;
  },

  /**
   * #4084 (hrn:node:hadronmemory.com:specs:cor:agt:120:02; who may release is V87, Proposed): give a task's outside item
   * back by clearing its external id, so the next create naming it claims it. Whoever may cancel the task may release
   * it (cor:agt:050:09: the owner, a worker up the owner's reporting chain, whoever manages the App, with #3323's
   * instruction arm), in ANY status, so the assignee alone may not; and refused exactly as cancel refuses
   * (TASK_NOT_OWNER, or TASK_NOT_FOUND for a task the caller cannot read). Authority is judged before anything about
   * the id, then a task holding none refuses TASK_EXTERNAL_ID_NONE; either way nothing is written. Nothing else about
   * the task changes. One team event, `task.external-id-released`, names the released id, for the team's reconcile
   * pass (agentTaskExternalIdChanges); it is passive history, never stall activity. The id is never set again on this
   * task: `externalId` is not in the update input (V29).
   */
  releaseAgentTaskExternalId: async (_: unknown, { taskRef: taskId, instruction }: { taskRef: string; instruction?: ActInstruction | null }, ctx: Context) =>
    mutateTask(ctx, taskId, async (tx, task, actor, app, txCtx) => {
      if (!(await mayDirectTask(tx, txCtx, app, actor, task))) {
        throw taskError('TASK_NOT_OWNER', "Only the task's owner, a worker the owner reports to, or whoever manages the App, releases its external id.", { taskId });
      }
      const released = task.externalId;
      if (released == null) {
        throw taskError('TASK_EXTERNAL_ID_NONE', 'This task holds no external id to release.', { taskId });
      }
      await tx.agentTask.update({ where: { id: task.id }, data: { externalId: null, ...updatedStamp(ctx) } });
      await appendTaskEvent(tx, {
        appId: app.id, taskId: task.id, actor: eventActor(ctx.userId),
        event: { type: EXTERNAL_ID_RELEASED, externalId: released },
      });
      await recordInstructedManagerAct(tx, app.id, actor, 'task.release-external-id', { taskId: task.id });
    }, {}, instruction),

  /**
   * #2651 (hrn:node:hadronmemory.com:specs:cor:agt:050:29, Proposed details): hand a STARTED task back, by its
   * assignee only. The task loses its assignee, goes back to pending and re-enters the queue (cor:agt:050:03), with
   * a returning WORKER added to `requirements.excludeWorkerIds` so the matcher never gives it back to that worker
   * (cor:agt:060:06); a person is not added, since the platform assigns only workers. The reason code (closed set)
   * rides the `task.handed-back` event; the optional text is stored on the task only (cor:agt:050:01, :11). No result
   * is written, and the task's children are left untouched (cor:agt:050:07). Leaving `started` ends every ORDINARY
   * stall episode the task had (cor:agt:050:13): no not-started or no-progress rule holds for a queued task, and the
   * `assignment.queued` appended here starts the unassignable rule's new episode. A finish-by episode is KEPT: the
   * hand-back keeps `finishBy`, and a task with a finish-by time follows only the finish-by rule (:13, :14), whose
   * episode runs until the task ends or the time is edited (gate-owner disposition, Xan, PR #3104 comment
   * 6556326061; the :29 vs :13 reconciliation is Vera's).
   *
   * Concurrency: `mutateTask` takes the assignee's per-worker lock and the task row `FOR UPDATE` before this judges
   * anything, so a concurrent finish (which takes the same locks) runs strictly before or after; the loser reads the
   * winner's committed state and is refused. The write is still a guarded `updateMany` on the consumed state.
   */
  handBackAgentTask: async (
    _: unknown,
    { taskRef, reason }: { taskRef: string; reason: { code: string; text?: string | null } },
    ctx: Context,
  ) => {
    const code = handBackCode(reason?.code);
    const text = optionalText(reason?.text, TASK_HAND_BACK_TEXT_MAX, 'reason.text');
    const handedBack = await mutateTask(ctx, taskRef, async (tx, task, actor, app) => {
      if (!isAssignee(actor, task)) {
        throw notAssignee(actor, "Only the task's assignee hands it back.", { taskId: taskRef });
      }
      refuseEnded(task);
      if (task.status !== 'started') {
        throw taskError('TASK_INVALID_TRANSITION', 'Only a started task is handed back.', { taskId: taskRef, status: task.status });
      }
      const requirements = withExcludedWorker(task.requirements, task.assigneeWorkerId);
      const now = new Date();
      const n = await tx.agentTask.updateMany({
        where: {
          id: task.id, appId: app.id, status: 'started',
          assigneeWorkerId: task.assigneeWorkerId, assigneeUserId: task.assigneeUserId,
        },
        data: {
          status: 'pending', startedAt: null, assigneeWorkerId: null, assigneeUserId: null,
          // #4291: the settings of the run that handed it back are not the next run's.
          appliedFamily: null, appliedModel: null, appliedEffort: null,
          ...(requirements ? { requirements } : {}),
          handBackReasonCode: code, handBackReasonText: text, handedBackAt: now,
          ...updatedStamp(ctx),
        },
      });
      if (n.count === 0) {
        throw taskError('TASK_INVALID_TRANSITION', 'Only a started task is handed back.', { taskId: taskRef });
      }
      const evActor = eventActor(ctx.userId);
      await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: evActor, event: { type: 'task.handed-back', code } });
      // #1707: it enters the queue again, and this event is the unassignable rule's queue-entry stamp (cor:agt:050:17).
      await appendTaskEvent(tx, { appId: app.id, taskId: task.id, actor: evActor, event: { type: 'assignment.queued' } });
      // #4265 (hrn:node:hadronmemory.com:specs:cor:agt:050:10 r20, Proposed; Peter, team chat #109434): a short-lived
      // worker that hands back its last open task is asked to end its session, as on a finish, a cancel or a
      // reassignment away. `task` is the row before the hand-back, so its assignee is the worker handing it back,
      // whose per-worker lock is held (`assignee: true`). The cause keeps `closeSessionWhenDone` out of it: the task
      // did not end, so a long-lived or leave-alone worker is never asked here.
      await requestSessionEnd(tx, { appId: app.id, task, actor: evActor, now, cause: 'handed-back' });
    }, { assignee: true });
    // #1707 (cor:agt:060:06): another free worker may take it right away; the returning worker is excluded.
    await matchAfterChange(ctx.db, handedBack.appId);
    return handedBack;
  },
};

/** #5910: the finishWithChild input. Omitted or null is false (the default, and how an update clears it); anything else but a boolean is refused. */
function finishWithChildInput(value: unknown): boolean {
  if (value != null && typeof value !== 'boolean') throw badInput('finishWithChild must be a boolean.');
  return value ?? false;
}

/**
 * #4856: the endConditions input as stored words. Omitted, null or [] states none (how an update clears them); a list
 * of TaskEndCondition names, each at most once; anything else is refused before any write.
 */
function endConditionsInput(value: unknown): StoredTaskEndCondition[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw badInput('endConditions must be a list.');
  const words = value.map((v) => {
    const word = endConditionFromName(v);
    if (!word) {
      throw badInput(`endConditions items must be one of ${TASK_END_CONDITIONS.map(endConditionName).join(', ')}.`);
    }
    return word;
  });
  if (new Set(words).size !== words.length) throw badInput('endConditions must not repeat a condition.');
  return TASK_END_CONDITIONS.filter((c) => words.includes(c));
}

/** #5910: the first line of the summary of a task the platform finished for its children. */
export const FINISHED_BY_CHILDREN_NOTE = 'Finished by its children';

/** #5910: the outcome-set and review-seat refusals that leave a finishWithChild parent to its owner, never bypassed. */
const AUTO_FINISH_REFUSALS: ReadonlySet<string> = new Set(['TASK_OUTCOME_NOT_IN_SET', 'TASK_OUTCOME_SET_UNUSABLE', 'SEAT_VERDICT_REQUIRED', 'TASK_END_CONDITION_UNMET']);

/**
 * #4856 (Holger's ruling (a); refusal shape Proposed, issue comment 7281346597): refuse a finish while a stated end
 * condition does not hold, with TASK_END_CONDITION_UNMET naming only the unmet stated conditions. A task stating none
 * finishes as before. Read-only; the caller holds the task row and the App task graph. Cancel and hand-back never call it.
 */
async function refuseUnmetEndConditions(tx: Prisma.TransactionClient, task: Pick<TaskRow, 'id' | 'appId' | 'endConditions'>): Promise<void> {
  const unmet = await unmetEndConditions(tx, task, storedEndConditions(task.endConditions));
  if (unmet.length) throw endConditionUnmet(task.id, unmet);
}

/**
 * #5910 (hrn:node:hadronmemory.com:specs:cor:agt:050:08, a second exception beside the carried finish; Holger's rulings
 * of 2026-12-02 in the issue body): finish, as the platform, the parent of a task that has just finished, when that
 * parent is marked finishWithChild, and then its parent by the same rule, one level at a time.
 *
 * Runs inside the finishing child's transaction, after the child's own write, so a failure rolls the child back with
 * it. For each level the parent row is locked FOR UPDATE and then judged (READ COMMITTED: every read after the lock sees
 * what committed before it), so two children finishing at once are serialized on the parent and only the later one,
 * which sees its sibling finished, finishes it: exactly once. The lock order is upward only (child, parent,
 * grandparent), as the finishing paths that reach here take it.
 *
 * The parent is finished only when it carries the flag, is STARTED (not pending, parked or ended; never AT0), has at
 * least one DIRECT child, and every direct child is FINISHED: a cancelled, open or backlog child blocks (cor:agt:050:04
 * treats a backlog child as not open, but it is not finished). It takes the outcome, summary and evidence of the child
 * whose finish completed it, with {@link FINISHED_BY_CHILDREN_NOTE} first in its summary; findings and role tasks are
 * not copied. The team's outcome set and the review-seat rule are judged as on a finish by hand: a refusal leaves the
 * parent started, so its owner is woken as today, and stops the climb.
 *
 * Nothing else a hand finish does is done: no session end or context reset (closeSessionWhenDone stays a client act),
 * and no per-worker lock is taken (it precedes every row lock, and a finish only frees a worker). The event's actor is
 * {@link PLATFORM_ACTOR}. A parent ended here leaves no CHILD_FINISHED wake and no owner-didn't-react alarm, since both
 * hold only while the parent is open (taskWakes.ts, stall.ts).
 *
 * Returns the ids finished, nearest first.
 */
export async function finishParentsWithChildren(
  tx: Prisma.TransactionClient,
  args: {
    appId: string; parentTaskId: string | null; txCtx: Context;
    last: { id: string; handle?: string | null; resultOutcome: string | null; resultSummary: string | null; resultEvidence: string | null };
  },
): Promise<string[]> {
  const done: string[] = [];
  let parentId = args.parentTaskId;
  let last = args.last;
  while (parentId) {
    const parent = await lockTask(tx, parentId);
    if (!parent || parent.appId !== args.appId || parent.handle === PROJECT_ZERO_HANDLE) break;
    if (!parent.finishWithChild || parent.status !== 'started') break;
    const outcome = last.resultOutcome;
    if (!outcome) break;
    const [children, unfinished] = await Promise.all([
      tx.agentTask.count({ where: { parentTaskId: parent.id } }),
      tx.agentTask.count({ where: { parentTaskId: parent.id, status: { not: 'finished' } } }),
    ]);
    if (children === 0 || unfinished > 0) break;
    try {
      // #4856 (gate ruling Q4): a parent whose stated end condition does not hold is left started for its owner.
      await refuseUnmetEndConditions(tx, parent);
      await refuseSeatFinishWithoutVerdict(tx, parent, outcome);
      await checkOutcomeInTeamSet(tx, args.txCtx, args.appId, outcome, (w) => TASK_OUTCOME_PATTERN.test(w));
    } catch (e) {
      const code = e instanceof GraphQLError ? e.extensions?.code : undefined;
      if (typeof code === 'string' && AUTO_FINISH_REFUSALS.has(code)) break;
      throw e;
    }
    const note = `${FINISHED_BY_CHILDREN_NOTE}: the last to finish was ${last.handle ?? last.id}.`;
    // The child's summary is copied whole, never cut: TASK_SUMMARY_MAX bounds what a caller sends, and this text is the
    // platform's (the note plus a summary that already passed it), so each level adds only the note's length.
    const summary = last.resultSummary ? `${note}\n\n${last.resultSummary}` : note;
    const n = await tx.agentTask.updateMany({
      where: { id: parent.id, status: 'started', finishWithChild: true },
      data: {
        status: 'finished', finishedAt: new Date(),
        resultOutcome: outcome, resultSummary: summary, resultEvidence: last.resultEvidence,
        updatedBy: null, updatedByWorkerId: null, updatedByAgentId: null,
      },
    });
    if (n.count === 0) break;
    await appendTaskEvent(tx, {
      appId: args.appId, taskId: parent.id, actor: PLATFORM_ACTOR,
      event: { type: 'task.finished', outcome, finishedByChildTaskId: last.id },
    });
    done.push(parent.id);
    last = { id: parent.id, handle: parent.handle, resultOutcome: outcome, resultSummary: summary, resultEvidence: last.resultEvidence };
    parentId = parent.parentTaskId;
  }
  return done;
}

/**
 * #2651: the GraphQL enum name (`MISSING_INPUT`) as the stored word (`missing_input`). Anything that is not exactly
 * one of the closed set's names is refused, so a direct caller cannot slip a stored word or free text past the enum.
 */
function handBackCode(value: unknown): TaskHandBackCode {
  const word = typeof value === 'string' && /^[A-Z_]+$/.test(value) ? value.toLowerCase() : null;
  if (!word || !(TASK_HAND_BACK_CODES as readonly string[]).includes(word)) {
    throw badInput(`reason.code must be one of ${TASK_HAND_BACK_CODES.map((c) => c.toUpperCase()).join(', ')}.`);
  }
  return word as TaskHandBackCode;
}

/**
 * #2651: the task's requirements with `workerId` added to `excludeWorkerIds` once, every other field kept. Null when
 * there is nothing to add (a person handed it back), so the caller leaves the column as it is.
 */
function withExcludedWorker(requirements: Prisma.JsonValue | null, workerId: string | null): Prisma.InputJsonObject | null {
  if (!workerId) return null;
  const r = requirements && typeof requirements === 'object' && !Array.isArray(requirements) ? requirements as Prisma.JsonObject : {};
  const current = Array.isArray(r.excludeWorkerIds) ? (r.excludeWorkerIds as string[]) : [];
  return { ...r, excludeWorkerIds: current.includes(workerId) ? current : [...current, workerId] } as Prisma.InputJsonObject;
}

/**
 * #2198: the advice an assignment earns, read in the write transaction: `unavailable`, `busy` and `paused` are pushed
 * onto `warn` (the privacy gate is applied after commit). Nothing for a user assignee, no assignee, or the caller
 * itself (a worker taking work for itself is not advised about its own state).
 */
async function assigneeAdvice(
  tx: Prisma.TransactionClient,
  appId: string,
  assignee: TaskParty | null,
  excludeTaskId: string | null,
  warn: TaskWarningCode[],
): Promise<void> {
  const workerId = assignee?.workerId ?? null;
  if (!workerId || workerId === currentActor().workerId) return;
  const facts = await readAssigneeFacts(tx, { appId, workerId, excludeTaskId, now: new Date() });
  if (facts.unavailable) warn.push('task.assign.assignee-unavailable');
  if (facts.busy) warn.push('task.assign.assignee-busy');
  if (facts.paused) warn.push('task.assign.assignee-paused');
  // #4855: the platform does not start a worker over its open session (cor:agt:070:08 S4); say so instead of failing silently.
  if (facts.sessionOpen) warn.push('task.assign.session-open');
}

/**
 * #1709 (cor:agt:070:08; Holger via Vera #10773 (6): assignment by hand launches too, not only matching). After the
 * assignment committed: if its assignee is a worker, ask the platform to start it through its host; only a worker with no
 * open session is started (V16, #4237), one with an open session has the task by its notice. Never fails the assignment; a worker it cannot start leaves the task waiting.
 */
async function launchAssignee(db: Context['db'], t: TaskRow, family?: string): Promise<void> {
  if (!t.assigneeWorkerId || !['pending', 'started'].includes(t.status)) return;
  await launchForAssignment(db as PrismaClient, { appId: t.appId, taskId: t.id, workerId: t.assigneeWorkerId, ...(family ? { family } : {}) });
}

// ── Queries ───────────────────────────────────────────────────────────────

/**
 * #4084: the most external ids one batch read names. With limit omitted the page is as long as the list, so this is
 * also that page's length: it stays within the admission model's omitted-page charge (DEFAULT_OMITTED_PAGE_SIZE, 100,
 * admissionComplexity.ts), so the batch can never be under-counted.
 */
export const TASK_EXTERNAL_IDS_MAX = 100;
/** #4084: the release event's type, shared by its writer and the changed-since read. */
const EXTERNAL_ID_RELEASED = 'task.external-id-released' as const;
/**
 * #4084 (cor:agt:120): the team events agentTaskExternalIdChanges reports, and the kind each is. The platform's own
 * assignment (`assignment.matched`) is an assignment like `task.assigned`.
 */
const EXTERNAL_ID_CHANGE_KINDS = {
  'task.assigned': 'ASSIGNED',
  'assignment.matched': 'ASSIGNED',
  'task.reassigned': 'REASSIGNED',
  'task.handed-back': 'HANDED_BACK',
  'task.cancelled': 'CANCELLED',
  'task.finished': 'FINISHED',
  [EXTERNAL_ID_RELEASED]: 'RELEASED',
} as const satisfies Partial<Record<TaskEventPayload['type'], string>>;

/**
 * #2654 (ruling 0269, cor:agt:050:14 "Overdue, the list filter"): a task is overdue when EITHER arm holds, judged on
 * the server's clock (`now`, the database clock at millisecond precision), and never for an ended or backlog task:
 *  (a) pending, not started, start-by strictly earlier than `now`; or
 *  (b) pending or started, finish-by strictly earlier than `now`, not finished or cancelled.
 * Blocking is ignored (R3, Proposed). Listing raises nothing. `overdueWhere` (the filter) and `isTaskOverdue` (the
 * `AgentTask.overdue` field) are two renderings of this one rule; the differential pin keeps them equal.
 */
export function overdueWhere(now: Date): Prisma.AgentTaskWhereInput {
  const open = { finishedAt: null, cancelledAt: null } as const;
  return {
    OR: [
      { status: 'pending', startBy: { lt: now }, startedAt: null, ...open },
      { status: { in: ['pending', 'started'] }, finishBy: { lt: now }, ...open },
    ],
  };
}

/**
 * The complement of {@link overdueWhere}, written out. SQL NOT over a nullable start-by or finish-by would also discard
 * the tasks with no deadline (NOT NULL is NULL), so each arm's negation guards its nullable column explicitly.
 */
export function notOverdueWhere(now: Date): Prisma.AgentTaskWhereInput {
  return {
    OR: [
      { finishedAt: { not: null } },
      { cancelledAt: { not: null } },
      {
        AND: [
          { OR: [{ status: { not: 'pending' } }, { startedAt: { not: null } }, { startBy: null }, { startBy: { gte: now } }] },
          { OR: [{ status: { notIn: ['pending', 'started'] } }, { finishBy: null }, { finishBy: { gte: now } }] },
        ],
      },
    ],
  };
}

export function isTaskOverdue(
  t: Pick<TaskRow, 'status' | 'startBy' | 'finishBy' | 'startedAt' | 'finishedAt' | 'cancelledAt'>,
  now: Date,
): boolean {
  if (t.finishedAt || t.cancelledAt) return false;
  const a = t.status === 'pending' && !t.startedAt && t.startBy != null && t.startBy < now;
  const b = (t.status === 'pending' || t.status === 'started') && t.finishBy != null && t.finishBy < now;
  return a || b;
}

/**
 * The database clock at the DateTime precision the API exposes, read once per request (the GraphQL context object is
 * per request) and shared by the `overdue` filter and the `overdue` field.
 */
const requestNow = new WeakMap<object, Promise<Date>>();
async function dbNowFor(c: { db: { $queryRaw: (...a: any[]) => Promise<any> } }): Promise<Date> {
  let p = requestNow.get(c);
  if (!p) {
    p = (c.db.$queryRaw`SELECT date_trunc('milliseconds', CURRENT_TIMESTAMP) AS now` as Promise<{ now: Date }[]>).then((r) => r[0].now);
    requestNow.set(c, p);
  }
  return p;
}

type ListArgs = {
  matchFailed?: boolean | null;
  appRef: string;
  status?: string[] | null;
  owner?: PartyInput;
  assignee?: PartyInput;
  creator?: PartyInput;
  tag?: string | null;
  tagsAny?: string[] | null;
  tagsAll?: string[] | null;
  source?: string | null;
  externalId?: string | null;
  /** #4084: tasks holding any of these external ids (1 to {@link TASK_EXTERNAL_IDS_MAX}). */
  externalIds?: string[] | null;
  /** #2649: tasks carrying a reference with exactly this target (and this kind when given); the label is ignored. */
  reference?: { kind?: string | null; target: string } | null;
  text?: string | null;
  overdue?: boolean | null;
  unresolvedFindings?: boolean | null;
  createdAfter?: unknown;
  createdBefore?: unknown;
  startedAfter?: unknown;
  startedBefore?: unknown;
  finishedAfter?: unknown;
  finishedBefore?: unknown;
  parentTaskRef?: string | null;
  rootsOnly?: boolean | null;
  queued?: boolean | null;
  limit?: number | null;
  offset?: number | null;
};

const STATUS_FROM_GQL: Record<string, TaskStatus> = {
  BACKLOG: 'backlog', PENDING: 'pending', STARTED: 'started', FINISHED: 'finished', CANCELLED: 'cancelled',
};

/** A party filter: names a party of the App, or matches nothing (never refuses — a filter, not a write). */
async function partyFilter(ctx: Context, app: TaskApp, input: PartyInput, prefix: 'owner' | 'assignee' | 'creator') {
  if (!input) return {};
  try {
    const p = await resolveParty(ctx, app, input, 'TASK_ASSIGNEE_INVALID');
    return partyColumns(prefix, p);
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code === 'TASK_ASSIGNEE_INVALID') return { id: { in: [] as string[] } };
    throw e;
  }
}

/**
 * #2212 A3 (cor:api:120:04): the ONE filter for an App's task list, shared by agentTasks and agentTasksPage so the page and
 * the list can never diverge (no per-resolver gate). Called only inside withReadableApp, so every filter narrows tasks the
 * caller may already read (cor:agt:050:21); refusals keep their order. AT0 is never listed (#2553).
 */
async function agentTaskListWhere(c: Context, app: TaskApp, args: ListArgs): Promise<Prisma.AgentTaskWhereInput> {
  // Narrow only after the existing App read gate. All filters run in SQL before paging.
  const filters: Prisma.AgentTaskWhereInput[] = [];
  if (args.matchFailed != null) filters.push({ matchFailedAt: args.matchFailed ? { not: null } : null });
  for (const [name, tags] of [['tagsAny', args.tagsAny], ['tagsAll', args.tagsAll]] as const) {
    // #2696: the bounds a task's own tags obey, so the read and write limits cannot drift.
    if (tags && tags.length > TASK_TAGS_MAX) throw badInput(`${name} takes at most ${TASK_TAGS_MAX} tags.`);
    if (tags?.some((t) => t.length > TASK_TAG_MAX)) throw badInput(`A ${name} tag is longer than ${TASK_TAG_MAX} characters.`);
  }
  if (args.tagsAny?.length) filters.push({ tags: { hasSome: args.tagsAny } });
  if (args.tagsAll?.length) filters.push({ tags: { hasEvery: args.tagsAll } });
  if (args.source != null) filters.push({ source: args.source });
  if (args.externalId != null) {
    // #3125 S2: after the App read gate above, so it only narrows tasks the caller may already read. Exact match.
    // Fix head 1: the same character count and surrogate check as the create (checkExternalIdText).
    if (typeof args.externalId !== 'string') throw badInput(`externalId must be 1 to ${TASK_EXTERNAL_ID_MAX} characters.`);
    try {
      checkExternalIdText(args.externalId);
    } catch (e) {
      if (e instanceof TaskReferenceError) throw badInput(e.message);
      throw e;
    }
    filters.push({ externalId: args.externalId });
  }
  if (args.externalIds != null) {
    // #4084 (cor:agt:120:02, cor:agt:050:21): the batch form, after the same App read gate, so it only narrows tasks
    // the caller may already read. Each entry passes the single form's check; one bad entry refuses the whole list,
    // naming its position and never its text. An empty list is refused rather than read as "no narrowing".
    const ids = args.externalIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > TASK_EXTERNAL_IDS_MAX) {
      throw badInput(`externalIds takes 1 to ${TASK_EXTERNAL_IDS_MAX} ids.`);
    }
    ids.forEach((id, i) => {
      try {
        if (typeof id !== 'string') throw new TaskReferenceError(`externalId must be 1 to ${TASK_EXTERNAL_ID_MAX} characters.`);
        checkExternalIdText(id);
      } catch (e) {
        if (e instanceof TaskReferenceError) throw badInput(`externalIds[${i}]: ${e.message}`);
        throw e;
      }
    });
    filters.push({ externalId: { in: ids } });
  }
  if (args.reference != null) {
    // #2649 (cor:agt:050:01): after the App read gate above, so it only narrows tasks the caller may already read.
    // jsonb containment: an element holding this target (and kind) matches whatever its label; never a prefix.
    const { target } = args.reference;
    if (typeof target !== 'string' || target.length < 1 || target.length > TASK_REFERENCE_TARGET_MAX) {
      throw badInput(`reference.target must be 1 to ${TASK_REFERENCE_TARGET_MAX} characters.`);
    }
    const element: Record<string, string> = { target };
    if (args.reference.kind != null) element.kind = refKind(args.reference.kind);
    filters.push({ references: { array_contains: [element] } });
  }
  if (args.unresolvedFindings === true) filters.push({ status: 'finished', unresolvedFindingIds: { isEmpty: false } });
  if (args.text != null) {
    // #2664: a case-insensitive substring over title and description. Trimmed, 1..TASK_TEXT_FILTER_MAX; the refusal
    // is fixed text (never the pattern) and comes after the App read gate, like the tag bounds above. Prisma's
    // `contains` does NOT escape LIKE wildcards, so %, _ and \ are escaped here and match literally.
    const text = args.text.trim();
    if (text.length < 1 || text.length > TASK_TEXT_FILTER_MAX) throw badInput(`text must be 1 to ${TASK_TEXT_FILTER_MAX} characters after trimming.`);
    const like = text.replace(/[\\%_]/g, '\\$&');
    filters.push({ OR: [
      { title: { contains: like, mode: 'insensitive' } },
      { description: { contains: like, mode: 'insensitive' } },
    ] });
  }
  for (const [prefix, field] of [['created', 'createdAt'], ['started', 'startedAt'], ['finished', 'finishedAt']] as const) {
    const range: { gte?: Date; lte?: Date } = {};
    for (const [suffix, op] of [['After', 'gte'], ['Before', 'lte']] as const) {
      const value = args[`${prefix}${suffix}`];
      if (value == null) continue;
      if (!(value instanceof Date) && !taskListDateTime.safeParse(value).success) {
        throw badInput(`${prefix}${suffix} must be an ISO date-time with a timezone offset.`);
      }
      const date = value instanceof Date ? value : new Date(value as string);
      if (!Number.isFinite(date.getTime())) throw badInput(`${prefix}${suffix} is not a valid date-time.`);
      range[op] = date;
    }
    if (range.gte && range.lte && range.gte > range.lte) throw badInput(`${prefix}After must not be later than ${prefix}Before.`);
    if (range.gte || range.lte) filters.push({ [field]: range });
  }
  if (args.overdue != null) {
    // One database-clock snapshot per request, shared with the `overdue` field, so a deadline crossing mid-request
    // cannot make the filter and the field disagree.
    const now = await dbNowFor(c);
    const late = overdueWhere(now);
    // SQL NOT over nullable startBy / finishBy alone would also discard tasks with no deadline: the negation is
    // written out so a task with neither time is never overdue and always falls in `false`.
    filters.push(args.overdue ? late : notOverdueWhere(now));
  }
  const statuses = args.status?.map((s) => STATUS_FROM_GQL[s] ?? s);
  const where: Prisma.AgentTaskWhereInput = {
    appId: app.id,
    ...(statuses?.length ? { status: { in: statuses } } : {}),
    ...(args.tag ? { tags: { has: args.tag } } : {}),
    ...(args.parentTaskRef ? { parentTaskId: (await resolveTaskRef(c, args.parentTaskRef, app.id)) ?? args.parentTaskRef } : {}),
    ...(args.queued ? { status: 'pending', assigneeWorkerId: null, assigneeUserId: null } : {}),
  };
  // #2553: AT0 is the platform's bookkeeping row, not a task anyone works: a LIST never shows it (it still reads by
  // id or handle, and `parentTaskId: AT0` lists the tasks that have no project). `rootsOnly` keeps meaning "the top
  // of the tree a person sees": the projects and the tasks with no project (children of AT0), never AT0 itself.
  const noZero: Prisma.AgentTaskWhereInput = { handle: { not: PROJECT_ZERO_HANDLE } };
  const rootsWhere: Prisma.AgentTaskWhereInput = args.rootsOnly
    ? rootTaskWhere()
    : {};
  const ownerWhere = await partyFilter(c, app, args.owner, 'owner');
  const assigneeWhere = await partyFilter(c, app, args.assignee, 'assignee');
  const creatorWhere = await partyFilter(c, app, args.creator, 'creator');
  return { AND: [where, noZero, rootsWhere, ownerWhere, assigneeWhere, creatorWhere, ...filters] };
}

/**
 * The list's page size: #4084, #4217: a batch read with no limit answers every task holding each id it names, up to the list
 * cap, instead of cutting at the list default. An id may have a history (finished and cancelled tasks no longer hold it,
 * cor:agt:120:02, 2026-11-14), so the page is NOT as long as the list: sizing it to the id count would drop tasks.
 */
function agentTaskListTake(args: ListArgs, take: number): number {
  return args.limit == null && args.externalIds?.length ? LIST_PAGE_MAX : take;
}

const AGENT_TASK_LIST_ORDER: Prisma.AgentTaskOrderByWithRelationInput[] = [{ createdAt: 'desc' }, { id: 'desc' }];

export const agentTaskQueries = {
  /** One task, or null when it does not exist or the caller may not read it (cor:agt:050:21). */
  agentTask: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    return withReadableTask(ctx, ref, async (_c, { task }) => task, true);
  },

  /** An App's tasks, newest first, for its participants and the App's own key (cor:agt:050:21, #1755). */
  agentTasks: async (_: unknown, args: ListArgs, ctx: Context) =>
    withReadableApp(ctx, args.appRef, async (c, app) => {
    const where = await agentTaskListWhere(c, app, args);
    return c.db.agentTask.findMany({
      omit: { resultFindings: true },
      where,
      orderBy: AGENT_TASK_LIST_ORDER,
      take: agentTaskListTake(args, clampListTake(args.limit)),
      skip: Math.max(0, args.offset ?? 0),
    });
    }, true),

  /**
   * #2212 A3 (hrn:node:hadronmemory.com:specs:cor:api:120:04): agentTasks as a page, `{ items, total, hasMore }`. The same
   * App read gate (cor:agt:050:21: an App the caller does not participate in answers APP_NOT_FOUND, like an absent one), the
   * same filter (agentTaskListWhere) and the same total order; `total` is a count over that identical filter, so it never
   * counts a task the list would not show. Sized like every pageArgs field: an omitted limit pages at 20, 0 is count-only,
   * over 200 is served as 200. Unlike agentTasks, an externalIds batch with no limit gets no special size: hasMore says
   * whether more of the batch remains (admission charges exactly this page, PAGE_ARGS_FIELDS).
   *
   * The rows and the total come from ONE repeatable-read snapshot (withReadableApp's `coherent`, #4224), so a task written or
   * deleted between the two reads cannot make total and hasMore disagree with the rows served (Beckett BLIND P2 on #4622).
   */
  agentTasksPage: async (_: unknown, args: ListArgs, ctx: Context) =>
    withReadableApp(ctx, args.appRef, async (c, app) => {
    const where = await agentTaskListWhere(c, app, args);
    const { take, skip } = pageArgs(args);
    const items = take === 0 ? [] : await c.db.agentTask.findMany({ omit: { resultFindings: true }, where, orderBy: AGENT_TASK_LIST_ORDER, take, skip });
    const total = await c.db.agentTask.count({ where });
    return pageEnvelope(items, total, skip);
    }, true, undefined, { coherent: true, countOf: (page) => page.items.length }),

  /**
   * A task and every task below it, root first then by creation. Null when the
   * root is missing or unreadable. Bounded at TASK_TREE_MAX rows.
   */
  agentTaskTree: async (_: unknown, { root }: { root: string }, ctx: Context) =>
    withReadableTask(ctx, root, async (c, readable) => {
    // #2553: AT0 is the reserved "no project" bucket, never a tree root; its children are the roots (rootTaskWhere).
    if (readable.task.handle === PROJECT_ZERO_HANDLE) return null;
    const rows = await c.db.$queryRaw<{ id: string; depth: number }[]>`
      WITH RECURSIVE tree AS (
        SELECT id, 0 AS depth FROM agent_tasks WHERE id = ${readable.task.id}
        UNION ALL
        SELECT t.id, tree.depth + 1 FROM agent_tasks t
        JOIN tree ON t.parent_task_id = tree.id
        WHERE t.app_id = ${readable.app.id} AND tree.depth < 64
      )
      SELECT id, depth FROM tree LIMIT ${TASK_TREE_MAX}`;
    const tasks = await c.db.agentTask.findMany({
      omit: { resultFindings: true },
      where: { id: { in: rows.map((r) => r.id) }, appId: readable.app.id },
    });
    const depth = new Map(rows.map((r) => [r.id, r.depth]));
    return tasks.sort((a, b) =>
      (depth.get(a.id)! - depth.get(b.id)!) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    }, true),

  /**
   * An App's team event stream (cor:agt:050:11, :21). #4098: oldest-first pages use the sealed
   * (tx_id,created_at,id) order from #4089; after remains an event id. A poll may lag behind an older
   * open transaction, but cannot skip its late commit or a later transaction's backdated stamp.
   * since stays a coarse time filter, not a continuation. newestFirst/before keep their history order.
   */
  agentTeamEvents: async (_: unknown, args: TeamEventsArgs, ctx: Context) =>
    withReadableApp(ctx, args.appRef, (c, app) => readTeamEvents(c, app, args, clampListTake(args.limit), ctx.db)),

  /**
   * #3933 (cor:api:120:04, cor:agt:050:11 FIT condition (c)): the same read as agentTeamEvents, the `<field>Page` sibling, so a
   * page tells the reader whether more remain. One row beyond the page is read to know; `nextCursor` is the id of the last event
   * served when more remain (pass it as `after`, or with newestFirst as `before`) and null on the last page.
   *
   * #3949 (cor:api:120:04, cor:agt:050:11): the page size has a FLOOR of 1. This envelope carries no `total`, so a zero page
   * could only say "is there anything", and `limit: 0` used to read the lookahead row yet serve none: events [], hasMore true,
   * nextCursor null, a continuation nobody could follow. `limit` <= 0 now reads one event (clamped, never refused, like
   * cor:api:090:04); hasMore true always carries a non-null nextCursor. The legacy agentTeamEvents list keeps `limit: 0` = [].
   */
  agentTeamEventsPage: async (_: unknown, args: TeamEventsArgs, ctx: Context) =>
    withReadableApp(ctx, args.appRef, async (c, app) => {
      const take = Math.max(1, clampListTake(args.limit));
      const rows = await readTeamEvents(c, app, args, take + 1, ctx.db);
      const events = rows.slice(0, take);
      const hasMore = rows.length > take;
      return { events, hasMore, nextCursor: hasMore ? events[events.length - 1]!.id : null };
    }, false, undefined, { countOf: (page) => page.events.length }),

  /**
   * #4084 (hrn:node:hadronmemory.com:specs:cor:agt:120, minimal write-back): what changed on the App's tasks that carry
   * an external id, oldest first, after an opaque cursor, for a team's reconcile pass. A generic question: it knows
   * nothing about trackers. Read from the team event stream inside the same read gate as agentTeamEvents
   * (cor:agt:050:21), so a change is exactly an event a reader could already see.
   *
   * A release clears the task's external id, so a filter on "tasks holding an id" could never return one (the FIT
   * finding the gate made binding): every change carries the id its task held WHEN it happened, judged in this read's
   * own order (#4107), so in the served order no change carrying an id follows that id's RELEASED. An id is set once, at
   * create, and cleared at most once, by a release whose event names it; so a change before the release carries the
   * released id, the release carries it too, and a change after the release (the task then holds none) is left out.
   * The answer is the same whenever it is read: a reader who polled between a cancel and the release saw the cancel,
   * and so does one who polls after both.
   *
   * Commit-safe order (Glen's blind P2 on #4089): `created_at` is stamped when a row is written, not when it commits, so
   * paging by it lets a reader pass a change whose transaction is still open, and never see it. The order is
   * `(tx_id, created_at, id)`, where `tx_id` is the writing transaction's id (set by the database), and only changes
   * whose transaction id is below this read's snapshot xmin are served: every transaction that could still add a row
   * has an id at or above xmin, so nothing can later appear behind a served cursor. A change is served once its
   * transaction and every older one have ended (xmin is cluster-wide); it may lag, it is never skipped. Rows from
   * before the column hold '0' and keep their (created_at, id) order. `tx_id` is never null: nothing writes it, and the
   * column default fills every insert.
   *
   * The id arm of the key (#4097): it decides only between rows of one transaction — distinct transactions get
   * distinct xid8s, and door-written rows stamp `created_at = now()`, fixed per transaction — and the release door
   * writes no other change-kind event for the task, so for door-written rows the id never decides released-id
   * retention; a full tie is reachable only by forced rows (the append-only trigger's INSERT arm leaves `tx_id` to
   * the writer). Whatever the id tail then does — the generator does not order within a millisecond — the served
   * order and the classification share the key, so no change carrying an id follows that id's RELEASED in the served
   * order (#4097 tests, blocks 1).
   */
  agentTaskExternalIdChanges: async (_: unknown, args: { appRef: string; after?: string | null; limit?: number | null }, ctx: Context) =>
    withReadableApp(ctx, args.appRef, async (c, app) => {
      const take = Math.max(1, clampListTake(args.limit));
      if (args.after != null) {
        // Scoped to this App: another App's cursor, or anything else, is just an unknown cursor.
        const known = isId(args.after)
          ? await c.db.agentTeamEvent.findFirst({ where: { id: args.after, appId: app.id }, select: { id: true } })
          : null;
        if (!known) throw badInput('after is not a cursor of this App. Pass the nextCursor (or a change\'s cursor) you read.');
      }
      const types = Object.keys(EXTERNAL_ID_CHANGE_KINDS);
      // `r` is the task's release, if any (at most one: the id is never set again). The id a change carries is the one
      // the task holds now, else, for a change at or before the release, the released id; after a release, none.
      // #4107: "before" and "after" are judged on the serving key (tx_id, created_at, id), the order the page is served
      // and the cursor advances in, never on created_at alone (a writer-stamped time): otherwise a change written after
      // the release with an older stamp kept the id and was served after RELEASED.
      // #4097: the id arm of that key decides only between rows of ONE transaction — distinct transactions get
      // distinct xid8s from the database and door-written rows stamp created_at = now(), fixed per transaction — and
      // no door writes a change-kind event and the release for one task in one transaction (the release door writes
      // only the release), so for door-written rows the id never decides; a tie is reachable only by forced rows.
      // #4097 (N14): both event-to-task joins are App-tight — agent_team_events.task_id carries no FK, so a forced or
      // legacy row can name another App's task: without the predicate such a row leaked that task's external id (or a
      // foreign RELEASED payload moved this App's boundary) and hydrated to no task mid-page.
      const rows = await c.db.$queryRaw<{ id: string; createdAt: Date; type: string; taskId: string; externalId: string }[]>`
        SELECT x.id, x."createdAt", x.type, x."taskId", x."externalId" FROM (
          SELECT e.id, e.created_at AS "createdAt", e.type, e.task_id AS "taskId", e.tx_id AS "txId",
                 COALESCE(t.external_id,
                   CASE WHEN (e.tx_id, e.created_at, e.id) <= (r.tx_id, r.created_at, r.id) THEN r.payload->>'externalId' END) AS "externalId"
          FROM agent_team_events e
          JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
          LEFT JOIN LATERAL (
            SELECT rr.id, rr.tx_id, rr.created_at, rr.payload FROM agent_team_events rr
            WHERE rr.task_id = e.task_id AND rr.app_id = e.app_id AND rr.type = ${EXTERNAL_ID_RELEASED}
            ORDER BY rr.tx_id, rr.created_at, rr.id LIMIT 1
          ) r ON true
          WHERE e.app_id = ${app.id}
            AND e.type IN (${Prisma.join(types)})
            AND e.tx_id < pg_snapshot_xmin(pg_current_snapshot())
            ${args.after != null ? Prisma.sql`AND (e.tx_id, e.created_at, e.id) > (SELECT tx_id, created_at, id FROM agent_team_events WHERE id = ${args.after})` : Prisma.empty}
        ) x
        WHERE x."externalId" IS NOT NULL
        ORDER BY x."txId", x."createdAt", x.id
        LIMIT ${take + 1}`;
      const page = rows.slice(0, take);
      const hasMore = rows.length > take;
      const tasks = await c.db.agentTask.findMany({
        omit: { resultFindings: true },
        where: { id: { in: [...new Set(page.map((r) => r.taskId))] }, appId: app.id },
      });
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const changes = page.map((r) => ({
        cursor: r.id,
        at: r.createdAt,
        kind: EXTERNAL_ID_CHANGE_KINDS[r.type as keyof typeof EXTERNAL_ID_CHANGE_KINDS],
        externalId: r.externalId as string,
        task: byId.get(r.taskId)!,
      }));
      return { changes, hasMore, nextCursor: hasMore ? rows[take - 1]!.id : null };
    }, false, undefined, { countOf: (page) => page.changes.length }),
};

/** #4316 item 4: exported so the parity pin (resolvers.teamEventCursor4098.test.ts) can tie its filter cases to these keys. */
export type TeamEventsArgs = { appRef: string; since?: unknown; after?: string | null; before?: string | null; newestFirst?: boolean | null; types?: string[] | null; codePrefix?: string | null; alarmsOnly?: boolean | null; alarmsInEffect?: boolean | null; taskRef?: string | null; limit?: number | null };

/** #4316: how long a held-back horizon stays quiet before `team_events.horizon_lag` says something. */
const HORIZON_LAG_MIN_AGE_MS = 30_000;
/** #4316: at most one horizon check (and so at most one line) per App per this window, per process. */
const HORIZON_LAG_LOG_INTERVAL_MS = 60_000;
/**
 * #4316 (keyed by App id): when the horizon was last CHECKED for that App in this process. Stamped when the
 * check runs, not when a line is emitted (#4372 fold): a healthy App runs the probe query at most once per
 * window instead of on every caught-up poll, and the line cadence — at most one per window — is unchanged,
 * because a line can only come from a check.
 */
const horizonLagLastCheckedAt = new Map<string, number>();
/** #4436 item 5: what a logged `errorCode` may look like (P2028, P1001, ECONNREFUSED); anything else is not logged. */
const HORIZON_ERROR_CODE_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** #4436 item 2: the test seam over the module-level throttle map (resolvers.teamEventHorizon4316.test.ts): reset between tests and read the size and membership the eviction pins assert on. Never used by production code. */
export const horizonThrottleForTest = {
  clear: (): void => horizonLagLastCheckedAt.clear(),
  size: (): number => horizonLagLastCheckedAt.size,
  has: (appId: string): boolean => horizonLagLastCheckedAt.has(appId),
};
/**
 * #4316: one operator line when a forward read came back short while committed events of the App are held back
 * at or above the snapshot horizon (cor:agt:050:11 records the horizon as built; a log line changes no
 * contract). The check is ONE indexed read (`app_id, tx_id`), made only for a short forward read; only rows
 * visible to the check's own snapshot count, so events of still-open transactions are not "held back" yet.
 * `created_at` is a UTC-labeled naive column, so the DB clock is read as UTC too — a session TimeZone would
 * skew the age by its offset. Best-effort by design: a failed or slow check must never change, delay or fail
 * the page it explains — the caller does not await it (#4372 fold).
 *
 * #4372 fold 2 (Peter, #114870): the check takes the ROOT POOLED CLIENT, never the read's own `c.db`. Under
 * `withReadableApp`'s App-key arm the whole read runs inside `inKeyReadTx`'s transaction and `c.db` there is
 * the TRANSACTION client; an un-awaited query on it outlives the resolver's return, dies P2028 ("Transaction
 * already closed") inside the catch below and is swallowed — the probe silently no-ops in exactly the
 * incident's error class. Pinned in resolvers.teamEventHorizon4316.test.ts: the direct-seam test drives
 * `readTeamEvents` through a REAL transaction and asserts the check ran on the root client (not a key read —
 * through the resolver the seam is un-pinnable at runtime: the transaction client is created inside
 * `withReadableApp`, hooking the shared client infects it, and an un-awaited probe on the transaction client
 * races the commit, so a key-arm behavioral pin cannot be deterministic). The resolver CALL SITES are
 * source-pinned in the same file (#4372 fold 3).
 *
 * #4372 fold 3: the check itself is bounded and observable. The statement races a timeout, so a wedged or
 * pool-starved probe releases its bookkeeping instead of holding it forever (Baylor F2), and a fault is no
 * longer silent: the catch emits its own `team_events.horizon_probe_error` line (Baylor F3 — "ran and found
 * nothing" stays silent, "errored" is now visible). The once-per-window map is capped (Baylor F5).
 *
 * #4408 (the #4372 review follow-ups): the cap EVICTS the least-recently-checked App instead of clearing
 * every throttle at once; the race timer is cleared on every path, not only success; and the fault line
 * carries the error's class and code, never its message.
 *
 * #4436: the eviction runs only when a NEW App arrives at the cap, an expired re-check of a mapped App
 * evicts nobody, and every check moves its App to the newest end of the map, so the oldest entry is
 * always the first key (O(1)). A logged `errorCode` must have the identifier shape.
 *
 * Exported for the #4408 direct pins (resolvers.teamEventHorizon4316.test.ts): the throttle bookkeeping,
 * the race timer and the fault line, driven on a stand-in root client.
 */
export async function logStalledHorizon(db: Context['db'], appId: string): Promise<void> {
  const now = Date.now();
  const last = horizonLagLastCheckedAt.get(appId);
  if (last != null && now - last < HORIZON_LAG_LOG_INTERVAL_MS) return;
  // Baylor F5: a long-lived server would otherwise accumulate one entry per App forever. #4408 item 1:
  // past the cap, evict the least-recently-checked App — NOT the whole map. Clear-all reset every App's
  // settle-throttle at once, so a hot fleet re-probed in a burst the moment any 1_001st App arrived;
  // eviction loses one window for one App. #4436 item 1: the guard names the case the comment always
  // claimed — a NEW App at the cap. An App already in the map (its window expired) is simply re-stamped
  // and makes no room, so it neither scans nor evicts a bystander. Every check does delete-then-set, which
  // moves the App to the newest end of the Map's insertion order, so that order IS recency order and the
  // least-recently-checked App is the first key: eviction is O(1), and ties go to the earliest-inserted,
  // which is deterministic. Caller-visible behaviour is unchanged (FIT, #4408): the throttle only paces
  // probes, so what a caller is served — which events, and the more-remain answer — is the same.
  if (!horizonLagLastCheckedAt.has(appId) && horizonLagLastCheckedAt.size >= 1_000) {
    horizonLagLastCheckedAt.delete(horizonLagLastCheckedAt.keys().next().value!);
  }
  horizonLagLastCheckedAt.delete(appId);
  horizonLagLastCheckedAt.set(appId, now);
  const startedAt = now;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const [row] = await Promise.race([
      db.$queryRaw<{ heldBack: number; oldestAgeMs: number | null }[]>`
        SELECT count(*)::int AS "heldBack",
               CASE WHEN min(created_at) IS NULL THEN NULL
                    ELSE round(extract(epoch FROM ((clock_timestamp() AT TIME ZONE 'UTC') - min(created_at))) * 1000)::int END AS "oldestAgeMs"
        FROM agent_team_events
        WHERE app_id = ${appId} AND tx_id >= pg_snapshot_xmin(pg_current_snapshot())`,
      // Baylor F2: bounded — the probe's promise settles at 5 s even if its statement never returns (the
      // pool connection heals when the statement eventually does; the bookkeeping does not wait for it).
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          // #4408 item 3: the bound's own fault is identified by its class on the log line below, never
          // by message text (a plain Error's name says nothing; this one says "the bound fired").
          const timedOut = new Error('horizon probe timeout');
          timedOut.name = 'HorizonProbeTimeoutError';
          reject(timedOut);
        }, 5_000);
        (timeout as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
    if (!row?.oldestAgeMs || row.oldestAgeMs < HORIZON_LAG_MIN_AGE_MS) return;
    console.log(JSON.stringify({
      event: 'team_events.horizon_lag', appId, heldBack: row.heldBack, oldestAgeMs: row.oldestAgeMs,
      at: new Date().toISOString(),
    }));
  } catch (error) {
    // Observability only: the served page is byte-identical whatever happens here. F3: visible, not silent.
    // #4408 item 3 (Bob P3.3): the line carries the error's class and code, never its message — a Prisma
    // connection error's message names the DB host and port, and internal logs are no reason to repeat
    // them. The two Prisma carriers spell the code differently: `code` on PrismaClientKnownRequestError
    // (P2028 …), `errorCode` on PrismaClientInitializationError (P1001, the usual DB-unreachable fault —
    // Jonas's BLIND P2 on #4433 caught the first cut reading only `code`). Either way a string or the key
    // is omitted rather than nulled; other errors carry neither. A non-Error throw names its kind; there
    // is no message to leak and none invented.
    const fault = typeof error === 'object' && error !== null ? (error as { code?: unknown; errorCode?: unknown }) : undefined;
    const rawCode = typeof fault?.code === 'string' ? fault.code
      : typeof fault?.errorCode === 'string' ? fault.errorCode : undefined;
    // #4436 item 5 (Baylor F2): the line's fixed-key, no-free-text claim must hold for ANY thrower, not just
    // Prisma and Node. A code with the identifier shape is logged; any other string is dropped, never
    // truncated or logged raw, so a thrower that puts a message (a host, a path) in `code` cannot leak it.
    const code = rawCode !== undefined && HORIZON_ERROR_CODE_SHAPE.test(rawCode) ? rawCode : undefined;
    console.log(JSON.stringify({
      event: 'team_events.horizon_probe_error', appId, ms: Date.now() - startedAt,
      errorName: error instanceof Error ? error.name : typeof error,
      ...(code ? { errorCode: code } : {}),
      at: new Date().toISOString(),
    }));
  } finally {
    // #4408 item 2 (Bob P3.2): cleared on EVERY path. The clear used to sit on the success path only, so
    // a faulted probe left the unref'd 5 s timer armed to fire harmlessly later — harmless, and still one
    // armed timer per fault. clearTimeout on an already-fired timer is a no-op, so this one clear point
    // serves the success, fault and bound-fired paths alike.
    clearTimeout(timeout);
  }
}

/**
 * #4372 fold: the probes the fire-and-forget call sites below have started and not yet finished. The page is
 * served without awaiting its probe, so a test that asserts on (the absence of) a `team_events.horizon_lag`
 * line needs a positive signal the probe has RUN; awaiting this settles every in-flight probe. Production
 * never awaits it — the probes complete on their own and a rejection is impossible (every await sits inside
 * the try above; the fold-3 timeout race rejects into the SAME catch, which only logs).
 *
 * #4372 fold 3 (Peter #114929/#115033): BOUNDED. A probe that cannot settle (a wedged statement, pool
 * exhaustion) FAILS the awaiting test after `timeoutMs` instead of hanging the run — the two host wedges
 * both hung here, freezing every horizon test on the shared host. The bound mirrors settleTeamEventHorizon's
 * own 10 s (src/test/teamEventHorizon.ts).
 */
const horizonProbes = new Set<Promise<void>>();
export async function teamEventHorizonSettled(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (horizonProbes.size) {
    if (Date.now() >= deadline) {
      throw new Error(`team events horizon: ${horizonProbes.size} probe(s) unsettled after ${timeoutMs} ms`);
    }
    await Promise.race([
      Promise.all([...horizonProbes]),
      new Promise<void>((resolve) => {
        const tick = setTimeout(resolve, 100);
        (tick as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
  }
}

/** Exported for the #4372 fold-2 pin: the probe's root-client seam is pinned from inside a REAL transaction (resolvers.teamEventHorizon4316.test.ts). */
export async function readTeamEvents(c: Context, app: { id: string }, args: TeamEventsArgs, take: number, probeDb: Context['db']) {
  const since = args.since == null ? null : parseStartBy(args.since);
  // #3933 (cor:agt:050:11 FIT): the newest-end read. `after` continues forward and `before` backward, so each belongs to one
  // direction; a cursor in the wrong one is refused rather than read as something else.
  const newestFirst = args.newestFirst === true;
  if (newestFirst && args.after) throw badInput('after continues the oldest-first read; with newestFirst pass before.');
  if (!newestFirst && args.before) throw badInput('before continues the newestFirst read; pass newestFirst: true with it.');
  /** #4316: the validated `after` cursor's serving key, read once up front and passed into the forward statement. */
  let afterKey: { id: string; txId: string; createdAt: string } | null = null;
  let beforeWhere: Prisma.AgentTeamEventWhereInput = {};
  if (args.before) {
    // Scoped to this App, like after: another App's event id is just an unknown cursor.
    const cursor = isId(args.before)
      ? await c.db.agentTeamEvent.findFirst({ where: { id: args.before, appId: app.id }, select: { id: true, createdAt: true } })
      : null;
    if (!cursor) throw badInput('before is not an event of this App. Pass the id of the last (oldest) event you read.');
    beforeWhere = { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] };
  }
  if (args.after) {
    // #4316 (cor:api:120:05): the cursor's key is read HERE, once, and passed into the forward statement, so a
    // cursor row deleted between the two statements still continues from its key instead of silently emptying
    // the page. The key round-trips as TEXT: a JS Date truncates to milliseconds and would re-serve rows of the
    // cursor's own transaction whose created_at carries microseconds. Scoped to this App: another App's event
    // id, or anything else, is just an unknown cursor (the refusal is unchanged).
    const [cursor] = isId(args.after)
      ? await c.db.$queryRaw<{ id: string; txId: string; createdAt: string }[]>`
          SELECT id, tx_id::text AS "txId", created_at::text AS "createdAt"
          FROM agent_team_events WHERE id = ${args.after} AND app_id = ${app.id} LIMIT 1`
      : [];
    if (!cursor) throw badInput('after is not an event of this App. Pass the id of the last event you read.');
    afterKey = cursor;
  }
  const taskId = args.taskRef ? (await resolveTaskRef(c, args.taskRef, app.id)) ?? args.taskRef : null;
  const where: Prisma.AgentTeamEventWhereInput = {
    appId: app.id,
    ...(since ? { createdAt: { gt: since } } : {}),
    ...((args.types?.length || args.codePrefix != null) ? { type: { ...(args.types?.length ? { in: args.types } : {}), ...(args.codePrefix != null ? { startsWith: escapePrismaLikePattern(args.codePrefix) } : {}) } } : {}),
    // #3934: alarms in effect are alarms, and an acknowledged alarm is out of effect by definition (cor:agt:050:20).
    ...(args.alarmsOnly || args.alarmsInEffect ? { severity: 'alarm' } : {}),
    ...(args.alarmsInEffect ? { acknowledgedAt: null } : {}),
    ...(taskId ? { taskId } : {}),
  };
  // #3934: an alarm is in effect only while unacknowledged and without a stored escalation end.
  const inEffect: Prisma.AgentTeamEventWhereInput = args.alarmsInEffect ? { escalationEnd: { is: null } } : {};
  // #4098: every oldest-first page, including the first, advances in the same commit-safe key as #4089.
  // tx_id below snapshot xmin is sealed: no transaction can later add a row behind a served cursor. A later
  // transaction with a backdated caller stamp still sorts later by tx_id. Within a sealed transaction, every
  // event is already visible, so (created_at,id) safely breaks ties. Historic tx_id=0 rows retain their old order.
  // The forward statement applies every filter and projects the row in ONE snapshot, including the mutable alarm
  // acknowledgements and ends. The cursor check and the task-ref lookup above are separate, earlier statements.
  type EventRow = Prisma.AgentTeamEventGetPayload<Record<string, never>>;
  const events = newestFirst ? await c.db.agentTeamEvent.findMany({
    where: { AND: [where, beforeWhere, inEffect] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
  }) : await c.db.$queryRaw<EventRow[]>`
    SELECT e.id, e.app_id AS "appId", e.type, e.task_id AS "taskId",
      e.actor_user_id AS "actorUserId", e.actor_worker_id AS "actorWorkerId", e.actor_agent_id AS "actorAgentId",
      e.actor_run_id AS "actorRunId", e.actor_app_key_id AS "actorAppKeyId",
      e.subject_worker_id AS "subjectWorkerId", e.subject_user_id AS "subjectUserId", e.severity, e.chain,
      e.acknowledged_by_user_id AS "acknowledgedByUserId", e.acknowledged_by_worker_id AS "acknowledgedByWorkerId",
      e.acknowledged_at AS "acknowledgedAt", e.payload, e.created_at AS "createdAt", e.episode_start AS "episodeStart"
    FROM agent_team_events e
    WHERE e.app_id = ${app.id}
      AND e.tx_id < pg_snapshot_xmin(pg_current_snapshot())
      ${afterKey ? Prisma.sql`AND (e.tx_id,e.created_at,e.id) > (${afterKey.txId}::xid8, ${afterKey.createdAt}::timestamp, ${afterKey.id})` : Prisma.empty}
      ${since ? Prisma.sql`AND e.created_at > ${since.toISOString()}::timestamp` : Prisma.empty}
      ${args.types?.length ? Prisma.sql`AND e.type IN (${Prisma.join(args.types)})` : Prisma.empty}
      ${args.codePrefix != null ? Prisma.sql`AND starts_with(e.type,${args.codePrefix})` : Prisma.empty}
      ${args.alarmsOnly || args.alarmsInEffect ? Prisma.sql`AND e.severity='alarm'` : Prisma.empty}
      ${args.alarmsInEffect ? Prisma.sql`AND e.acknowledged_at IS NULL AND NOT EXISTS (SELECT 1 FROM alarm_escalation_ends z WHERE z.event_id=e.id)` : Prisma.empty}
      ${taskId ? Prisma.sql`AND e.task_id=${taskId}` : Prisma.empty}
    ORDER BY e.tx_id,e.created_at,e.id
    LIMIT ${take}`;
  // #4316: a short forward read is the only read that can mean "the horizon is holding events of this App
  // back"; one best-effort check, never a change to what is served. #4372 fold: not awaited — a slow probe
  // must not delay the page it explains (the function's own contract); tests observe it via
  // teamEventHorizonSettled(). #4372 fold 2: the probe runs on `probeDb` (the request's root pooled client,
  // passed by the resolver) — never on `c.db`, which is the App-key transaction's client under `withReadableApp`'s
  // key arm and would close under the un-awaited query (see logStalledHorizon).
  if (!newestFirst && events.length < take) {
    // F1 (Baylor's #4372 delta): the .catch makes the chain self-absorbing — the promise parked in
    // horizonProbes can never reject, whatever the function's own catch body does or stops doing.
    const probe = logStalledHorizon(probeDb, app.id).catch(() => {}).finally(() => { horizonProbes.delete(probe); });
    horizonProbes.add(probe);
  }
  // #4135: use the stored AgentTask.handle (cor:agt:050:01, Proposed), once per page.
  // Event task ids are retained after deletion; an absent row must never invent a handle.
  const taskIds = [...new Set(events.flatMap(e => e.taskId ? [e.taskId] : []))];
  const tasks = taskIds.length ? await c.db.agentTask.findMany({
    where: { appId: app.id, id: { in: taskIds } }, select: { id: true, handle: true },
  }) : [];
  const handles = new Map(tasks.map(t => [t.id, t.handle]));
  return events.map(e => ({ ...e, taskHandle: e.taskId ? handles.get(e.taskId) ?? null : null }));
}

// ── Field resolvers ───────────────────────────────────────────────────────

export type PartyView = { kind: 'WORKER' | 'USER'; id: string; name: string | null; urn: string | null };

const workerPartyOf = tickBatch<string, PartyView | null>(async (ctx, ids) => {
  const rows = await ctx.db.worker.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, slug: true, app: { select: { urn: true } } } });
  return new Map(rows.map((w) => [w.id, { kind: 'WORKER' as const, id: w.id, name: w.name, urn: composeWorkerUrn(w.app.urn, w.slug) }]));
}, null);
const userPartyOf = tickBatch<string, { id: string; handle: string | null } | null>(async (ctx, ids) => {
  const rows = await ctx.db.user.findMany({ where: { id: { in: ids } }, select: { id: true, handle: true } });
  return new Map(rows.map((u) => [u.id, u]));
}, null);
/** #3934: the fields of an event row the escalation end is read from. */
type AlarmEndRow = { id: string; severity: string | null; acknowledgedAt: Date | null };
/**
 * #3934 (V77): when this alarm's escalation ended: the earlier of its acknowledgement and its RECORDED end. Nothing is
 * worked out here (the pass or the acknowledgement wrote the record once), so a read cannot move the value. Batched per
 * request: one lookup serves a page.
 */
const alarmEndOf = tickBatch<AlarmEndRow, Date | null>(async (ctx, rows) => {
  const recorded = await ctx.db.alarmEscalationEnd.findMany({ where: { eventId: { in: rows.map((r) => r.id) } }, select: { eventId: true, endedAt: true } });
  const at = new Map(recorded.map((r) => [r.eventId, r.endedAt]));
  const earlier = (a: Date | null | undefined, b: Date | null | undefined): Date | null =>
    a && b ? (a.getTime() <= b.getTime() ? a : b) : a ?? b ?? null;
  return new Map(rows.map((r) => [r, earlier(r.acknowledgedAt, at.get(r.id))]));
}, null);
const hasOpenChild = tickBatch<string, boolean>(async (ctx, ids) => {
  const rows = await ctx.db.agentTask.findMany({ where: { parentTaskId: { in: ids }, status: { in: OPEN } }, select: { parentTaskId: true }, distinct: ['parentTaskId'] });
  return new Map(rows.map((r) => [r.parentTaskId as string, true]));
}, false);

/**
 * #3867: the full rows of the tasks the caller may READ, in the arms of {@link withReadableTask} (a run principal in its
 * own App, the App's own key inside one read transaction, or a participant, decided once per distinct App). An id that
 * is missing or unreadable is absent from the map and its caller answers as a missing task does.
 */
async function readableTasks(ctx: Context, ids: string[]): Promise<Map<string, TaskRow>> {
  const out = new Map<string, TaskRow>();
  const fill = (rows: TaskRow[]) => { for (const r of rows) out.set(r.id, r); };
  if (isRunPrincipal(ctx) && !ctx.userId) {
    if (!ctx.appId) return out;
    const rows = await inRunTeamReadTx<TaskRow[] | null>(ctx, ctx.appId, () => null, (c, app) => c.db.agentTask.findMany({ where: { id: { in: ids }, appId: app.id } }));
    fill(rows ?? []);
    return out;
  }
  const key = appKeyCaller(ctx);
  const heads = await ctx.db.agentTask.findMany({ where: { id: { in: ids } }, select: { id: true, appId: true } });
  if (key) {
    const own = heads.filter((h) => h.appId === key.appId);
    if (!own.length) return out;
    const rows = await inKeyReadTx<TaskRow[] | null>(ctx, key.appId, () => null, (tx, app) =>
      tx.db.agentTask.findMany({ where: { id: { in: own.map((h) => h.id) }, appId: app.id } }));
    fill(rows ?? []);
    return out;
  }
  const readableApps = new Set<string>();
  await Promise.all([...new Set(heads.map((h) => h.appId))].map(async (appId) => {
    const app = await loadApp(ctx, appId);
    if (app && (await resolveTaskActor(ctx, app))) readableApps.add(appId);
  }));
  const readable = heads.filter((h) => readableApps.has(h.appId)).map((h) => h.id);
  if (readable.length) fill(await ctx.db.agentTask.findMany({ where: { id: { in: readable } } }));
  return out;
}
const readableTask = tickBatch<string, TaskRow | null>(readableTasks, null);

/** A sanitized party projection — never the User object (#552: no other tenant's identity fields). Batched per request (#3867). */
export async function partyView(ctx: Context, workerId: string | null, userId: string | null): Promise<PartyView | null> {
  if (workerId) {
    const party = await workerPartyOf(ctx, workerId);
    return party ?? { kind: 'WORKER', id: workerId, name: null, urn: null };
  }
  if (userId) {
    const u = await userPartyOf(ctx, userId);
    return { kind: 'USER', id: userId, name: u?.handle ?? null, urn: null };
  }
  return null;
}

type RelationDirection = 'blockedBy' | 'blocks' | 'clones';
type RelationPage = { items: TaskRow[]; total: number; hasMore: boolean };
type RelationRequest = {
  id: string;
  direction: RelationDirection;
  take: number;
  skip: number;
  settle: (page: RelationPage) => void;
  fail: (error: unknown) => void;
};

/**
 * #2764: the relation requests one request's field resolvers raised in the current tick. Keyed by the Context OBJECT
 * (a WeakMap, not a field): a copy made for another caller or transaction (`{ ...ctx, userId }`) never inherits the
 * original's queue, so a batch holds one caller's requests only. Nothing here outlives its flush: the queue is
 * removed before the flush starts and no result is kept, so a later read always reaches the database.
 */
const relationQueues = new WeakMap<Context, RelationRequest[]>();

/**
 * #2644 / #2764: bounded same-App dependency reads, batched per request. GraphQL starts every list item's field
 * resolver in one synchronous pass, so the requests raised in that pass are served together by
 * {@link flushTaskRelations}: a 200-row list costs a fixed number of queries, not two per row.
 */
function taskRelations(ctx: Context, id: string, direction: RelationDirection, args: { limit?: number | null; offset?: number | null }): Promise<RelationPage> {
  const { take, skip } = pageArgs(args);
  return new Promise((settle, fail) => {
    let queue = relationQueues.get(ctx);
    if (!queue) {
      const fresh: RelationRequest[] = (queue = []);
      relationQueues.set(ctx, fresh);
      queueMicrotask(() => {
        relationQueues.delete(ctx);
        void flushTaskRelations(ctx, fresh);
      });
    }
    queue.push({ id, direction, take, skip, settle, fail });
  });
}

/** A caller with no readable parent gets exactly the page a missing task gets. */
const emptyRelationPage = (skip: number): RelationPage => pageEnvelope([] as TaskRow[], 0, skip);

async function flushTaskRelations(ctx: Context, requests: RelationRequest[]): Promise<void> {
  try {
    const taskIds = [...new Set(requests.map((r) => r.id))];
    const parents = await readableRelationParents(ctx, taskIds, requests);
    for (const r of requests) r.settle(parents.get(r) ?? emptyRelationPage(r.skip));
  } catch (e) {
    for (const r of requests) r.fail(e);
  }
}

/**
 * The relation page of every REQUESTED parent the caller may read, by the SAME gate the per-task read used: a
 * participant of the parent's App (decided once per distinct App, since the actor depends on the App alone), or the
 * App's own key inside ONE transaction holding the App's shared anchors. A parent that is missing or unreadable is
 * absent from the map, and the caller answers it with the empty page.
 */
async function readableRelationParents(ctx: Context, taskIds: string[], requests: RelationRequest[]): Promise<Map<RelationRequest, RelationPage>> {
  const key = appKeyCaller(ctx);
  const heads = await ctx.db.agentTask.findMany({ where: { id: { in: taskIds } }, select: { id: true, appId: true } });
  if (!key) {
    const readableApps = new Set<string>();
    await Promise.all(
      [...new Set(heads.map((h) => h.appId))].map(async (appId) => {
        const app = await loadApp(ctx, appId);
        if (app && (await resolveTaskActor(ctx, app))) readableApps.add(appId);
      }),
    );
    return relationPages(ctx.db, heads.filter((h) => readableApps.has(h.appId)), requests);
  }
  const own = heads.filter((h) => h.appId === key.appId);
  if (!own.length) return new Map();
  const pages = await inKeyReadTx<Map<RelationRequest, RelationPage> | null>(ctx, key.appId, () => null, async (txCtx, app) => {
    const rows = await txCtx.db.agentTask.findMany({ where: { id: { in: own.map((h) => h.id) }, appId: app.id }, select: { id: true, appId: true } });
    return relationPages(txCtx.db, rows, requests);
  });
  return pages ?? new Map();
}

/**
 * Count and page every (parent, direction, take, skip) in a fixed number of statements. The related task is the
 * parent's blocker (`blockedBy`) or dependent (`blocks`), in the parent's own App, ordered by id; the window numbers
 * each parent's rows so a page is exactly `offset .. offset+limit` of ITS OWN list.
 */
async function relationPages(
  db: Context['db'],
  parents: Array<{ id: string; appId: string }>,
  requests: RelationRequest[],
): Promise<Map<RelationRequest, RelationPage>> {
  const known = new Set(parents.map((p) => p.id));
  const mine = requests.filter((r) => known.has(r.id));
  const out = new Map<RelationRequest, RelationPage>();
  if (!mine.length) return out;
  const totals = new Map<string, number>(); // `${direction}:${parent}` -> total
  const related = new Map<string, TaskRow>();
  const relatedIds = new Map<string, string[]>(); // `${direction}:${take}:${skip}:${parent}` -> related ids, in order
  for (const direction of ['blockedBy', 'blocks', 'clones'] as const) {
    const ofDirection = mine.filter((r) => r.direction === direction);
    if (!ofDirection.length) continue;
    const parentIds = [...new Set(ofDirection.map((r) => r.id))];
    const counts = direction === 'clones'
      ? await db.$queryRaw<Array<{ parent: string; n: number }>>`
          SELECT c.cloned_from_id AS parent, count(*)::int AS n FROM agent_tasks c
          JOIN agent_tasks p ON p.id = c.cloned_from_id AND p.app_id = c.app_id
          WHERE c.cloned_from_id IN (${Prisma.join(parentIds)}) GROUP BY c.cloned_from_id`
      : direction === 'blockedBy'
      ? await db.$queryRaw<Array<{ parent: string; n: number }>>`
          SELECT l.task_id AS parent, count(*)::int AS n FROM agent_task_blockers l
          JOIN agent_tasks p ON p.id = l.task_id JOIN agent_tasks r ON r.id = l.blocker_task_id AND r.app_id = p.app_id
          WHERE l.task_id IN (${Prisma.join(parentIds)}) GROUP BY l.task_id`
      : await db.$queryRaw<Array<{ parent: string; n: number }>>`
          SELECT l.blocker_task_id AS parent, count(*)::int AS n FROM agent_task_blockers l
          JOIN agent_tasks p ON p.id = l.blocker_task_id JOIN agent_tasks r ON r.id = l.task_id AND r.app_id = p.app_id
          WHERE l.blocker_task_id IN (${Prisma.join(parentIds)}) GROUP BY l.blocker_task_id`;
    for (const c of counts) totals.set(`${direction}:${c.parent}`, c.n);
    // One windowed read per distinct page shape (limit, offset); every parent that asked for it shares the statement.
    const shapes = new Map<string, { take: number; skip: number; parentIds: string[] }>();
    for (const r of ofDirection) {
      if (r.take === 0 || !totals.get(`${direction}:${r.id}`)) continue;
      const s = shapes.get(`${r.take}:${r.skip}`) ?? { take: r.take, skip: r.skip, parentIds: [] };
      if (!s.parentIds.includes(r.id)) s.parentIds.push(r.id);
      shapes.set(`${r.take}:${r.skip}`, s);
    }
    for (const s of shapes.values()) {
      const upper = s.skip + s.take;
      const rows = direction === 'clones'
        ? await db.$queryRaw<Array<{ parent: string; related: string }>>`
            SELECT parent, related FROM (
              SELECT c.cloned_from_id AS parent, c.id AS related,
                     row_number() OVER (PARTITION BY c.cloned_from_id ORDER BY c.id) AS rn
              FROM agent_tasks c
              JOIN agent_tasks p ON p.id = c.cloned_from_id AND p.app_id = c.app_id
              WHERE c.cloned_from_id IN (${Prisma.join(s.parentIds)})) w
            WHERE rn > ${s.skip} AND rn <= ${upper} ORDER BY parent, related`
        : direction === 'blockedBy'
        ? await db.$queryRaw<Array<{ parent: string; related: string }>>`
            SELECT parent, related FROM (
              SELECT l.task_id AS parent, l.blocker_task_id AS related,
                     row_number() OVER (PARTITION BY l.task_id ORDER BY l.blocker_task_id) AS rn
              FROM agent_task_blockers l
              JOIN agent_tasks p ON p.id = l.task_id JOIN agent_tasks r ON r.id = l.blocker_task_id AND r.app_id = p.app_id
              WHERE l.task_id IN (${Prisma.join(s.parentIds)})) w
            WHERE rn > ${s.skip} AND rn <= ${upper} ORDER BY parent, related`
        : await db.$queryRaw<Array<{ parent: string; related: string }>>`
            SELECT parent, related FROM (
              SELECT l.blocker_task_id AS parent, l.task_id AS related,
                     row_number() OVER (PARTITION BY l.blocker_task_id ORDER BY l.task_id) AS rn
              FROM agent_task_blockers l
              JOIN agent_tasks p ON p.id = l.blocker_task_id JOIN agent_tasks r ON r.id = l.task_id AND r.app_id = p.app_id
              WHERE l.blocker_task_id IN (${Prisma.join(s.parentIds)})) w
            WHERE rn > ${s.skip} AND rn <= ${upper} ORDER BY parent, related`;
      for (const row of rows) {
        const k = `${direction}:${s.take}:${s.skip}:${row.parent}`;
        const list = relatedIds.get(k) ?? [];
        list.push(row.related);
        relatedIds.set(k, list);
      }
    }
  }
  const wanted = [...new Set([...relatedIds.values()].flat())];
  if (wanted.length) for (const t of await db.agentTask.findMany({ where: { id: { in: wanted } }, omit: { resultFindings: true } })) related.set(t.id, t);
  for (const r of mine) {
    const items = (relatedIds.get(`${r.direction}:${r.take}:${r.skip}:${r.id}`) ?? []).map((id) => related.get(id)).filter((t): t is TaskRow => !!t);
    out.set(r, pageEnvelope(items, totals.get(`${r.direction}:${r.id}`) ?? 0, r.skip));
  }
  return out;
}

export const agentTaskFieldResolvers = {
  AgentTaskResult: {
    /** Result is reachable only through the existing task read gate; no separate finding read surface. */
    findings: (result: { findings?: unknown }, args: { limit?: number | null; offset?: number | null }) => {
      const stored = result.findings;
      const items = (stored ?? []) as TaskFinding[];
      const { take, skip } = pageArgs(args);
      return pageEnvelope(items.slice(skip, skip + take), items.length, skip);
    },
  },
  AgentTask: {
    /**
     * #4084 (cor:agt:120: mark-tracked is given the portal URL as the server prints it): the portal's existing task
     * page. Not the `/app/u/<urn>` resolver, which has no agent-task kind (the FIT finding). Null when FRONTEND_URL is
     * unset or malformed, like Node.portalUrl (#881), so no client ever builds the link.
     */
    portalUrl: (t: TaskRow) => {
      const base = getPortalBaseUrl();
      return base ? `${base}/app/apps/${encodeURIComponent(t.appId)}/tasks/${encodeURIComponent(t.id)}` : null;
    },
    /** #2654: true exactly when the `overdue` filter would list this task now (same rule, same server clock). */
    overdue: async (t: TaskRow, _a: unknown, c: any) => isTaskOverdue(t, await dbNowFor(c)),
    /** #3816 (V22): present only on the create answer that ran the match; a later read has none. */
    matchSkipped: (t: TaskRow & { matchSkipped?: unknown }) => t.matchSkipped ?? null,
    matchFailure: (t: TaskRow) => t.matchFailedAt && t.matchFailedReason ? { reason: t.matchFailedReason, failedAt: t.matchFailedAt } : null,
    /** #2663: current dispositions, in immutable finding order, separate from the finished result. */
    findingDispositions: (t: TaskRow, args: { limit?: number | null; offset?: number | null }) => {
      const rows = t.findingDispositions as unknown as { findingId: string; disposition: string; reference: TaskReference | null }[];
      // The locked writer stores finding order; broad reads need not load the immutable findings payload.
      const items = rows.map(d => ({ ...d, reference: d.reference ? { ...d.reference, kind: REFERENCE_KIND_TO_GQL[d.reference.kind] } : null }));
      const { take, skip } = pageArgs(args);
      return pageEnvelope(items.slice(skip, skip + take), items.length, skip);
    },
    /**
     * #3325: the one CURRENT stored disposition for `findingId` on THIS task (exact match, no trim or case-fold), or null.
     * Reached only through the existing task read gate, like the paged field; a real-but-undisposed id, an unknown id and an
     * id stored only on another task all read as null, so the field is no existence oracle. No event, no reference fetch.
     */
    findingDisposition: (t: TaskRow, args: { findingId: string }) => {
      const rows = t.findingDispositions as unknown as { findingId: string; disposition: string; reference: TaskReference | null }[];
      const d = rows.find(r => r.findingId === args.findingId);
      return d ? { ...d, reference: d.reference ? { ...d.reference, kind: REFERENCE_KIND_TO_GQL[d.reference.kind] } : null } : null;
    },
    blockedBy: async (task: TaskRow, args: { limit?: number | null; offset?: number | null }, ctx: Context) => taskRelations(ctx, task.id, 'blockedBy', args),
    blocks: async (task: TaskRow, args: { limit?: number | null; offset?: number | null }, ctx: Context) => taskRelations(ctx, task.id, 'blocks', args),
    /** #2646 (cor:agt:050:02): the clones made from this task, paged, in this task's own App; each as its own read answers. */
    clones: async (task: TaskRow, args: { limit?: number | null; offset?: number | null }, ctx: Context) => taskRelations(ctx, task.id, 'clones', args),
    /**
     * #2646: the task this one was cloned from, as that task's OWN read answers (cor:acl:110:02): the gate is judged
     * here, not inherited from the clone's, so a source the caller cannot read, a source in another App (the server
     * never makes one) and a source since removed all read as null, never as an error.
     */
    clonedFrom: async (task: TaskRow, _: unknown, ctx: Context) => {
      if (!task.clonedFromId) return null;
      return withReadableTask(ctx, task.clonedFromId, async (c, r) => (r.task.appId === task.appId ? r.task : null), true);
    },
    /** #2553: the per-App handle. Never null in the database; the column is optional only in the client type. */
    handle: (t: TaskRow) => t.handle!,
    /**
     * #3878 (hrn:node:hadronmemory.com:specs:cor:urn:010:01; ruling 0278): the task's URN, computed from the App's
     * CURRENT urn and the stored handle, handle in lower case (agentTaskUrn, through {@link servedAgentTaskUrn}). After an App rename only the new
     * spelling is emitted; the old one still resolves through the App's alias map. Null only when the stored App urn
     * cannot compose the fixed-arity URN (a wrong address is worse than none), as Worker.urn and Grant.urn do.
     */
    urn: async (t: TaskRow, _a: unknown, ctx: Context): Promise<string | null> => {
      // #3950: one rule with global search's task hits (servedAgentTaskUrn).
      return servedAgentTaskUrn(await loadAppUrn(ctx, t.appId), t.handle!);
    },
    taskNumber: (t: TaskRow) => String(t.taskNumber),
    status: (t: TaskRow) => t.status.toUpperCase(),
    owner: (t: TaskRow, _: unknown, ctx: Context) => partyView(ctx, t.ownerWorkerId, t.ownerUserId),
    assignee: (t: TaskRow, _: unknown, ctx: Context) => partyView(ctx, t.assigneeWorkerId, t.assigneeUserId),
    result: (t: TaskRow, _: unknown, ctx: Context) => {
      const view = (row: TaskRow) => row.status === 'finished' && row.resultOutcome
        ? { outcome: row.resultOutcome, summary: row.resultSummary, evidence: row.resultEvidence, ...(row.resultFindings != null ? { findings: row.resultFindings } : {}), ...(row.resultWorkedFromRoleTaskRefs != null ? { workedFromRoleTaskRefs: row.resultWorkedFromRoleTaskRefs } : {}) }
        : null;
      if (t.status !== 'finished' || !t.resultOutcome || Object.hasOwn(t, 'resultFindings')) return view(t);
      // #2662: wide list/tree/relation rows omit the large payload. Only a selected result loads it, under the
      // SAME task read gate (including the App-key arm), rechecked at this read rather than trusting an old row.
      // #3867: the recheck of one request's rows is decided together (readableTasks), not once per row.
      return readableTask(ctx, t.id).then((task) => (task ? view(task) : null));
    },
    /** #4856: the stated end conditions as TaskEndCondition names, in the closed set's order; [] states none. */
    endConditions: (t: TaskRow) => storedEndConditions(t.endConditions).map(endConditionName),
    /** #2651 (cor:agt:050:29, :01): the latest hand-back, readable as the task is; null when never handed back. */
    handBack: (t: TaskRow) =>
      t.handBackReasonCode && t.handedBackAt
        ? { code: t.handBackReasonCode.toUpperCase(), text: t.handBackReasonText, handedBackAt: t.handedBackAt }
        : null,
    /** #6207 (cor:agt:050:15): the waiting mark while it is in effect; null when unset or past its end (it has ended). */
    waitingReason: (t: TaskRow) => (waitingInEffect(t) ? t.waitingReason : null),
    waitingUntil: (t: TaskRow) => (waitingInEffect(t) ? t.waitingUntil : null),
    requirements: (t: TaskRow) => {
      const r = (t.requirements ?? null) as Record<string, unknown> | null;
      if (!r) return null;
      return {
        role: (r.role as string) ?? null,
        roles: (r.roles as string[]) ?? null,
        teamWorkerId: (r.teamWorkerId as string) ?? null,
        familyIn: (r.familyIn as string[]) ?? null,
        familyNotIn: (r.familyNotIn as string[]) ?? null,
        excludeWorkerIds: (r.excludeWorkerIds as string[]) ?? null,
        minTier: (r.minTier as string) ?? null,
        modelGroupIn: (r.modelGroupIn as string[]) ?? null,
        modelGroupNotIn: (r.modelGroupNotIn as string[]) ?? null,
      };
    },
    /** #4291 (cor:agt:050:01): the task's own run settings; null when it names none. */
    runSettings: (t: TaskRow) => taskRunSettingsOf(t),
    /**
     * #4291: the settings the run actually used, stamped from the assignee's open session when the task started; null
     * before that (and for a task no worker session started). Beside `runSettings`, so an override a running worker did
     * not apply is visible.
     */
    appliedRunSettings: (t: TaskRow) =>
      t.startedAt && (t.appliedFamily || t.appliedModel || t.appliedEffort)
        ? { family: t.appliedFamily, model: t.appliedModel, effort: t.appliedEffort }
        : null,
    /** #2649 (cor:agt:050:01 References): the stored strings, in order; nothing about any target is read. */
    references: (t: TaskRow) => storedTaskReferences(t.references).map(r => ({ kind: REFERENCE_KIND_TO_GQL[r.kind], target: r.target, label: r.label ?? null })),
    /** #1709 (cor:agt:050:10) — the request this task's end made; the task was already read, so its readers read it. */
    sessionEndRequest: async (t: TaskRow, _: unknown, ctx: Context) => {
      // #4223: a task may carry several requests, one for each time it ended under a worker or was reassigned away
      // from one. Only its CURRENT worker assignee's is shown, the latest: a request made of a former assignee names
      // that worker's session, and whoever reads the task now must never take it for its own (#4253 blind review,
      // Cedric P2-1). The former assignee is woken for it instead (taskWakes.ts, END_SESSION). And a reader that IS
      // a worker reads only a request addressed to itself (Peter, team chat #108945): a person, a run or an App key
      // reads the assignee's, with the worker it asks in `workerId`.
      if (!t.assigneeWorkerId) return null;
      const reader = currentActor().workerId;
      if (reader && reader !== t.assigneeWorkerId) return null;
      const r = await ctx.db.taskSessionEndRequest.findFirst({
        where: { taskId: t.id, workerId: t.assigneeWorkerId }, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
      });
      return r ? { ...r, resolution: r.resolution ? r.resolution.toUpperCase().replace(/-/g, '_') : null } : null;
    },
    /** cor:agt:050:03 — pending with no assignee. Derived, never stored. */
    queued: (t: TaskRow) => t.status === 'pending' && !t.assigneeWorkerId && !t.assigneeUserId,
    /** cor:agt:050:04 — started with at least one open child. Derived, never stored. */
    waitingOnChildren: async (t: TaskRow, _: unknown, ctx: Context) => {
      if (t.status !== 'started') return false;
      return hasOpenChild(ctx, t.id);
    },
    createdBy: (t: TaskRow, _: unknown, ctx: Context) => partyView(ctx, t.createdByWorkerId, t.createdByWorkerId ? null : t.createdBy),
    assignedBy: (t: TaskRow, _: unknown, ctx: Context) =>
      t.assignedAt ? partyView(ctx, t.assignedByWorkerId, t.assignedByWorkerId ? null : t.assignedBy) : null,
  },
  AgentTeamEvent: {
    /**
     * #3941 (hrn:node:hadronmemory.com:specs:cor:urn:010:01, App event row): the event's URN
     * hrn:appevent:<root>:<app-slug>:<event-id>, computed from the App's CURRENT urn and the event id
     * ({@link composeAppEventUrn}); never stored. After an App rename only the new spelling is emitted; the old one still
     * resolves through the App's alias map. Null only when the stored App urn cannot compose the fixed-arity URN, so
     * one such row never fails the whole list, as AgentTask.urn and Grant.urn do.
     */
    urn: async (e: { id: string; appId: string }, _: unknown, ctx: Context): Promise<string | null> => {
      const appUrn = await loadAppUrn(ctx, e.appId);
      if (appUrn === null) return null;
      try {
        return composeAppEventUrn(appUrn, e.id);
      } catch (error) {
        // Only the compose refusal is null; a fault propagates (#2975, cor:api:260:01).
        if (!(error instanceof UrnParseError || error instanceof UrnNotQualifiedError)) throw error;
        return null;
      }
    },
    // Page reads already hydrate this field in one batch. AcknowledgeAlarm returns a single raw event.
    taskHandle: async (e: { appId: string; taskId: string | null; taskHandle?: string | null }, _: unknown, ctx: Context) => {
      if (e.taskHandle !== undefined) return e.taskHandle;
      if (!e.taskId) return null;
      return (await ctx.db.agentTask.findFirst({ where: { id: e.taskId, appId: e.appId }, select: { handle: true } }))?.handle ?? null;
    },
    // #2755: a dark-worker alarm's evidence is for a reader of the worker's internals; every other payload is as written.
    payload: async (e: { type: string; appId: string; payload: unknown }, _: unknown, ctx: Context) => {
      const { eventPayloadFor } = await import('../../../../team/lib/agentTasks/darkWorker.js');
      return eventPayloadFor(e, ctx);
    },
    severity: (e: { severity: string | null }) => (e.severity === 'alarm' ? 'ALARM' : null),
    // #3934 (V77): when this alarm's escalation ended, from the same answer the wake schedule uses; null while in effect and on any
    // ordinary event. Batched per request, so a page of events costs one evaluation, not one per row.
    escalationEndedAt: (e: AlarmEndRow, _: unknown, ctx: Context) => (e.severity === 'alarm' ? alarmEndOf(ctx, e) : null),
    actor: (e: { actorWorkerId: string | null; actorUserId: string | null }, _: unknown, ctx: Context) =>
      partyView(ctx, e.actorWorkerId, e.actorWorkerId ? null : e.actorUserId),
    subjectWorker: (e: { subjectWorkerId: string | null }, _: unknown, ctx: Context) =>
      e.subjectWorkerId ? partyView(ctx, e.subjectWorkerId, null) : null,
    subjectUser: (e: { subjectUserId: string | null }, _: unknown, ctx: Context) =>
      e.subjectUserId ? partyView(ctx, null, e.subjectUserId) : null,
    acknowledgedBy: (e: { acknowledgedByWorkerId: string | null; acknowledgedByUserId: string | null }, _: unknown, ctx: Context) =>
      partyView(ctx, e.acknowledgedByWorkerId, e.acknowledgedByWorkerId ? null : e.acknowledgedByUserId),
  },
};

/** The event types T1 writes — exported for the SDL description and tests. */
export const AGENT_TASK_EVENT_TYPES = TASK_EVENT_TYPES;
