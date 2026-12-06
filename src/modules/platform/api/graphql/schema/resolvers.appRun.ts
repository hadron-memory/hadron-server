import { isAgentInstalledForAppOperation, listAppInstallationsWithDerivedLicense } from '../../../lib/appAgent.js';
import { triggerBudgetPatch, type TriggerRunBudgets } from '../../../lib/automation/runBudgets.js';
import { configSelection } from '../../../lib/automation/identities.js';
import { captureSetupConsent, captureSetupOutcome } from '../../../lib/automation/pins.js';
import { summarizeAutomation } from '../../../lib/automation/approvalSummary.js';
// Headless-run surfaces (spec 040 plan §9): schedule CRUD, the run audit
// read surface (cor:api:120-shaped), manual trigger, and the kill switch.

import { GraphQLError } from 'graphql';
import { assertNoReservedJsonKey } from '../../../../../shared/lib/jsonKeyReserved.js';
// Spec 049 Phase 3b — a trigger's scopeRef, gated and resolved in the App's context.
import { resolveScopeForTrigger } from '../../../../core/lib/scopes.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { bootPromptRefusal } from '../../../lib/bootPrompt/refusal.js';
import {
  mintAppRun,
  handleSpawnCompletion,
  RunLaunchDeniedError,
  setQuotaLimit as setQuotaLimitKernel,
  ensureQuotaRowsForScope,
  type QuotaScopeKind,
} from '../../../jobs/appRuns.js';
import { mintWebhookPlatformToken, generateWebhookSecret } from '../../webhooks.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { nextCronOccurrence } from '../../../jobs/scheduler.js';
import { parsePolicyLink, explainPolicyChain, type PolicyAction } from '@hadron-memory/access-control';
import {
  assertFullyQualifiedUrn,
  splitNodeUrn,
  normalizeUrnForLookup,
  legacyMemoryUrnToCanonical,
} from '../../../../../shared/lib/urn.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../lib/auth/workerRead.js';
import { resolveAppRunRef, composeAppRunUrn } from '../../../lib/entityRef/appRunRef.js';
import { AppRunNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { assertAppRunRefShape } from '../../../lib/entityRef/appRunRefShape.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { type Context, requireOrgRole, requireOwnerOrOrgRole, isPlatformAdmin } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { admitWorkerTrigger, workerBoundActor, workerTriggerGrantEnforced, workerTriggerWouldBeAdmitted } from '../../../lib/grants/triggerGrant.js';
import { requirePersonOnlyAct } from '../../../../auth/lib/auth/personAsThemselves.js';
import { authorizationDenied, AUTHORIZATION_DENIED_CODE } from '../../../../auth/lib/auth/authorizationDenied.js';
import { hasAppRelationship } from '../../../lib/auth/appRelationship.js';
import { refHasUnstorableChars } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { isRefusedPrincipal } from '../../../../auth/lib/auth/requestPrincipal.js';
import { managesApp } from '../../../lib/auth/appManagement.js';
import { isStrictOwner } from '../../../../auth/lib/auth/strictOwner.js';
import { type OwnerRef, isOwnedBy, personalAppRunsEnabled } from '../../../../auth/lib/owner.js';

/** Orderable columns on the appRuns list (#833). Mirrors the SDL enum. */
export type AppRunSortField = 'createdAt' | 'startedAt' | 'finishedAt' | 'status' | 'duration';

/**
 * #836 — the status filter, widened from one value to a disjunction.
 *
 * Semantics follow conventions:multi-ref-scope-args (#805/PR #808), where the
 * traps were already paid for:
 *   - OMITTED (undefined/null) means NO status filter, unchanged from today.
 *   - An explicitly EMPTY list is the EMPTY scope and matches nothing. It must
 *     NOT fall back to "all" — that relabels one scope as another, the exact
 *     trap the convention calls out.
 *   - Values are deduped. An unknown member never reaches here: GraphQL enum
 *     validation rejects it at the schema layer, so "fail loudly" is free.
 *
 * `status` (singular) is deprecated but still accepted for one release. When
 * both are supplied `statuses` wins, so a client migrating field-by-field can
 * never end up with the two silently ANDed.
 */
export function buildStatusFilter(
  status?: string | null,
  statuses?: string[] | null,
): Record<string, unknown> {
  if (statuses !== undefined && statuses !== null) {
    // Explicitly empty ⇒ empty scope. `in: []` matches nothing in Prisma,
    // which is exactly the intent — spelled out because it reads like a bug.
    const deduped = [...new Set(statuses)];
    return { status: { in: deduped as never } };
  }
  if (status) return { status: status as never };
  return {};
}

/**
 * #833 — server-side ordering for the appRuns list. Without it a client table
 * could only sort the window it already held, so "the slowest run" meant "the
 * slowest of the most recent 200" — an affordance that quietly lies.
 *
 * Two things every branch must carry:
 *   - an `id` TIEBREAK, or rows with equal sort keys (every run sharing a
 *     status, say) shuffle between offset pages;
 *   - `nulls: 'last'` on the nullable timestamps. A PENDING run has no
 *     startedAt/finishedAt, and Postgres would otherwise float those nulls to
 *     the top of a DESC sort — burying the finished runs the operator asked to
 *     rank.
 *
 * Default stays createdAt desc: existing callers depend on newest-first.
 */
export function buildAppRunOrderBy(
  sortBy?: AppRunSortField | null,
  sortDir?: 'asc' | 'desc' | null,
): Record<string, unknown>[] {
  const dir = sortDir === 'asc' ? 'asc' : 'desc';
  const tiebreak = { id: dir } as Record<string, unknown>;
  switch (sortBy) {
    case 'startedAt':
      return [{ startedAt: { sort: dir, nulls: 'last' } }, tiebreak];
    case 'finishedAt':
      return [{ finishedAt: { sort: dir, nulls: 'last' } }, tiebreak];
    case 'status':
      return [{ status: dir }, tiebreak];
    case 'duration':
      // #855: the stored generated app_runs.duration_ms (finished_at - started_at). NULL (unstarted or unfinished) last
      // in both directions, like the timestamps; negative (clock skew) as stored.
      return [{ durationMs: { sort: dir, nulls: 'last' } }, tiebreak];
    case 'createdAt':
    default:
      return [{ createdAt: dir }, tiebreak];
  }
}

/** #3457: createAgentSchedule's input minus the schedule's own name, plus nothing: the pin never depends on the name. */
export type PreviewAgentScheduleInput = Omit<CreateAgentScheduleInput, 'name' | 'policy' | 'scopeRef'>;

export interface CreateAgentScheduleInput extends TriggerRunBudgets {
  /** App reference — PK or fully-qualified URN (the platform-wide `ref` convention). */
  appRef: string;
  name: string;
  /** Recurring: 5-field cron. XOR with runAt (#510). */
  cron?: string | null;
  /** One-shot: run once at this ISO instant. XOR with cron (#510). */
  runAt?: string | null;
  timezone?: string | null;
  entryNodeUrn: string;
  /** Agent reference — PK or URN; must be installed in the App. */
  agentRef?: string | null;
  /** On-behalf-of user (cor:agt:010:01). v1: only the caller themself. */
  runAsSelf?: boolean | null;
  eventData?: Record<string, unknown> | null;
  policy?: unknown;
  aiConfigName?: string | null;
  /** Spec 049 Phase 3b — the trigger's scope (id, or a name in the App's context); update: '' clears. */
  scopeRef?: string | null;
  enabled?: boolean | null;
}

/**
 * #4893: resolve an App ref on an org-scoped door, or answer the door's bare unknown-App
 * NOT_FOUND — missing, malformed and ambiguous all answer the same bytes (the door's stated
 * non-disclosure posture, cor:api:120:01). A database fault propagates.
 */
async function resolveAppRefOrNotFound(ctx: Context, ref: string): Promise<string> {
  try {
    return (await resolveAppRef(ctx.db, ref)).id;
  } catch (e) {
    if (isAppRefResolutionFailure(e)) throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
    throw e;
  }
}

type QuotaScopeRef = { scopeKind: QuotaScopeKind; scopeId: string };

/**
 * #5074: the counter scopes a quota door reads or sets, after its access gate (cor:acl:050:04, cor:dmo:050:12).
 *  - `orgRef` (with or without `appRef`): the organization's ADMIN gate, unchanged.
 *  - `appRef` alone: an organization's App takes the same callers as the `orgRef` form; a person's App takes the owner,
 *    owner-role members and a platform admin. Every denial (and a refused principal on a person's App) answers the
 *    bytes of an unknown ref, so the door does not tell a caller which Apps exist (cor:api:120:01).
 *  - `userRef` alone: that person as themself, or a platform admin; a refused principal is FORBIDDEN.
 * `target` is the one scope a limit is set for; `scopes` is every scope a read shows.
 */
async function resolveQuotaScopes(
  ctx: Context,
  refs: { orgRef?: string | null; appRef?: string | null; userRef?: string | null },
): Promise<{ scopes: QuotaScopeRef[]; target: QuotaScopeRef }> {
  const has = (v?: string | null) => v != null && v.trim() !== '';
  const orgRef = has(refs.orgRef) ? refs.orgRef! : null;
  const appRef = has(refs.appRef) ? refs.appRef! : null;
  const userRef = has(refs.userRef) ? refs.userRef! : null;
  if ((!orgRef && !appRef && !userRef) || (userRef && (orgRef || appRef))) {
    throw new GraphQLError('Give orgRef, orgRef with appRef, appRef alone, or userRef alone.', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  const notFound = () => new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });

  if (userRef) {
    if (isRefusedPrincipal(ctx)) throw authorizationDenied();
    const self = ctx.userId === userRef;
    if (!self && !isPlatformAdmin(ctx)) throw authorizationDenied();
    if (!self) {
      // A ref no row can hold names nothing (a NUL or lone surrogate would fail in the driver, not as NOT_FOUND).
      if (refHasUnstorableChars(userRef)) throw new GraphQLError('User not found.', { extensions: { code: 'NOT_FOUND' } });
      const live = await ctx.db.user.findFirst({ where: { id: userRef, deletedAt: null }, select: { id: true } });
      if (!live) throw new GraphQLError('User not found.', { extensions: { code: 'NOT_FOUND' } });
    }
    const t: QuotaScopeRef = { scopeKind: 'user', scopeId: userRef };
    return { scopes: [t], target: t };
  }

  if (orgRef) {
    const { id: organizationId } = await resolveOrgRef(ctx.db, orgRef);
    await requireOrgRole(ctx, organizationId, 'ADMIN');
    const org: QuotaScopeRef = { scopeKind: 'org', scopeId: organizationId };
    if (!appRef) return { scopes: [org], target: org };
    const id = await resolveAppRefOrNotFound(ctx, appRef);
    const app = await ctx.db.app.findFirst({ where: { id, organizationId, deletedAt: null }, select: { id: true } });
    if (!app) throw notFound();
    const a: QuotaScopeRef = { scopeKind: 'app', scopeId: app.id };
    return { scopes: [org, a], target: a };
  }

  // appRef alone.
  const id = await resolveAppRefOrNotFound(ctx, appRef!);
  const app = await ctx.db.app.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  if (!app) throw notFound();
  const a: QuotaScopeRef = { scopeKind: 'app', scopeId: app.id };
  if (app.ownerUserId === null && app.organizationId !== null) {
    try {
      await requireOwnerOrOrgRole(ctx, app, 'ADMIN');
    } catch (e) {
      // Only the gate's ACCESS refusal folds into the unknown-ref answer (cor:api:120:01); any other error is a fault and
      // propagates.
      if (e instanceof GraphQLError && e.extensions?.code === AUTHORIZATION_DENIED_CODE) throw notFound();
      throw e;
    }
    // An App of a deleted organization answers as the orgRef form does not (it refuses the organization): not found.
    const liveOrg = await ctx.db.organization.findFirst({ where: { id: app.organizationId, deletedAt: null }, select: { id: true } });
    if (!liveOrg) throw notFound();
    const org: QuotaScopeRef = { scopeKind: 'org', scopeId: app.organizationId };
    return { scopes: [org, a], target: a };
  }
  if (app.ownerUserId === null) throw notFound();
  // A person's App: never an App key, an impersonated session or a run.
  if (isRefusedPrincipal(ctx)) throw notFound();
  const admin = isPlatformAdmin(ctx);
  if (!admin && !(await managesApp(ctx, app))) throw notFound();
  // The owner's own account counters are the owner's (or a platform admin's), not the App manager's.
  const ownerRows = admin || ctx.userId === app.ownerUserId;
  return {
    scopes: ownerRows ? [a, { scopeKind: 'user', scopeId: app.ownerUserId }] : [a],
    target: a,
  };
}

/** Resolve the App ref (PK or URN), require it live, and require org-ADMIN on its org. */
export async function requireScheduleAdmin(ctx: Context, appRef: string) {
  const { id } = await resolveAppRef(ctx.db, appRef);
  const app = await ctx.db.app.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  if (!app) {
    throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
  }
  await requireOwnerOrOrgRole(ctx, app, 'ADMIN');
  // Schedules, webhooks, and the policy-debug surface all key off an
  // organization (AgentSchedule/AgentWebhook.organizationId are still
  // required non-null columns) — not yet modeled for a user-owned App.
  if (!app.organizationId) {
    throw new GraphQLError('This operation is not supported for user-owned Apps yet.', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return { id: app.id, organizationId: app.organizationId };
}

/**
 * #2642: the automation's name for a failed run's plain reason, only when the
 * CALLER passes the same gate that lists schedules and webhooks
 * (`requireScheduleAdmin`). Any miss or failure — denied, user-owned App,
 * deleted or foreign trigger, other trigger kind — is null, so the caller sees
 * the generic wording with the same shape; the lookup is pinned to the run's
 * own App.
 */
export async function authorizedTriggerLabel(
  ctx: Context,
  run: { appId?: string | null; triggerKind?: string | null; triggerId?: string | null },
): Promise<string | null> {
  try {
    if (!run.appId || !run.triggerId) return null;
    const app = await requireScheduleAdmin(ctx, run.appId);
    const where = { id: run.triggerId, appId: app.id, organizationId: app.organizationId, deletedAt: null };
    if (run.triggerKind === 'SCHEDULE') return (await ctx.db.agentSchedule.findFirst({ where, select: { name: true } }))?.name ?? null;
    if (run.triggerKind === 'WEBHOOK') return (await ctx.db.agentWebhook.findFirst({ where, select: { name: true } }))?.name ?? null;
    return null;
  } catch {
    return null;
  }
}

/** Next occurrence for a cron+timezone pair, as a typed BAD_USER_INPUT on invalid input. */
function validatedCronNext(cron: string, timezone: string): Date {
  try {
    return nextCronOccurrence(cron, timezone);
  } catch {
    throw new GraphQLError(
      `Invalid cron expression "${cron}" or timezone "${timezone}".`,
      { extensions: { code: 'BAD_USER_INPUT' } },
    );
  }
}

/** Parse an ISO runAt into a Date, typed BAD_USER_INPUT on garbage (#510 one-shots). */
function validatedRunAt(runAt: string): Date {
  const d = new Date(runAt);
  if (Number.isNaN(d.getTime())) {
    throw new GraphQLError(`Invalid runAt "${runAt}" — use an ISO-8601 datetime.`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return d;
}

/** runAsSelf REQUIRES an authenticated user — never silently degrade to a no-user run (PR-493). */
function resolveRunAsSelf(ctx: Context, runAsSelf: boolean | null | undefined): string | null {
  if (!runAsSelf) return null;
  if (!ctx.userId) {
    throw new GraphQLError('runAsSelf requires an authenticated user.', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  return ctx.userId;
}

/**
 * A persisted on-behalf-of identity belongs to its user, not to the trigger's
 * administrators (cor:agt:010:01; #1643). Run this on the locked current row;
 * neither clearing nor replacing its identity permits another actor to edit it.
 */
function requireStoredRunOwner(ctx: Context, userId: string | null): void {
  if (ctx.impersonation || (userId !== null && !isStrictOwner(ctx, userId))) {
    throw new GraphQLError('Only the stored run-as user may change this trigger.', {
      extensions: { code: 'FORBIDDEN' },
    });
  }
}

/** Require a current App relationship for an identity retained or newly selected by an edit. */
async function requireRunIdentityRelationship(ctx: Context, appId: string, userId: string | null): Promise<void> {
  if (userId && !(await hasAppRelationship(ctx.db, appId, userId))) {
    throw new GraphQLError('The on-behalf-of user has no live relationship with this App.', {
      extensions: { code: 'RELATIONSHIP_MISSING' },
    });
  }
}

/**
 * #1565 (Codex-worker P1, Jane): who may read a run WITHOUT an org READER row.
 * `hadron_run_task` lets an App's own key and a user with a live App
 * relationship (AppMember or active subscriber) launch a run, and points them
 * at `hadron_get_run` to read it; the org-READER gate alone refused exactly
 * those starters. Shared by GraphQL `appRun` and the MCP tool, so the two
 * never drift. Admits:
 *   - a platform admin;
 *   - a PURE App-key principal (no userId) for its own App's runs — a user's
 *     App SELECTION is not that credential
 *     (findings:auth-appid-credential-vs-selection);
 *   - a user for a run that runs on their behalf (`userId`), or a MANUAL run
 *     they started (`createdBy`), while they STILL have a live relationship
 *     with the run's App (revoked membership authorizes nothing). `createdBy`
 *     counts only on MANUAL runs: scheduled and webhook runs copy the
 *     trigger configuration's creator into it (scheduler.ts, webhooks.ts), so
 *     on those it does not mean "started this run" (Copilot on #1565).
 *     Other members' runs stay masked: an envelope can carry another user's
 *     data.
 * Anyone else falls through to the org-READER gate, unchanged.
 */
export async function mayReadAppRunWithoutOrgRole(
  ctx: Context,
  run: { appId: string; organizationId: string | null; userId: string | null; createdBy: string | null; triggerKind: string },
): Promise<boolean> {
  // #5077 (F3a-2; cor:dmo:050:12): a run of an App a person owns (no organization) is read by the App's own key and by a
  // user for their own run (the arms below), never by a platform admin and never by an impersonated session, a run
  // principal or an ambiguous actor. The person-run branch comes first, so no organization arm sees a null id.
  if (run.organizationId === null) {
    if (!ctx.userId) return !!ctx.appId && ctx.appId === run.appId;
    if (isRefusedPrincipal(ctx)) return false;
    const own = run.userId === ctx.userId || (run.triggerKind === 'MANUAL' && run.createdBy === ctx.userId);
    return own && (await hasAppRelationship(ctx.db, run.appId, ctx.userId));
  }
  // #5077 (decision d; cor:dmo:050:12): the platform-admin arm reads an organization's run only, never a person's (above).
  if (isPlatformAdmin(ctx)) return true;
  if (!ctx.userId) return !!ctx.appId && ctx.appId === run.appId;
  if (ctx.impersonation) return false;
  const own = run.userId === ctx.userId || (run.triggerKind === 'MANUAL' && run.createdBy === ctx.userId);
  return own && (await hasAppRelationship(ctx.db, run.appId, ctx.userId));
}

/**
 * The run read gate as one boolean (#1577): the narrow own-run arm, else an org READER. `appRun` answers null on false,
 * and a nested field that must be authorized on its own (`AppRun.servedPrompt`, #2047) asks the SAME predicate instead of
 * leaning on the parent query. Only an authorization denial is false; any other error still surfaces.
 */
export async function canReadAppRun(
  ctx: Context,
  run: { appId: string; organizationId: string | null; userId: string | null; createdBy: string | null; triggerKind: string },
): Promise<boolean> {
  if (await mayReadAppRunWithoutOrgRole(ctx, run)) return true;
  // #5077 (F3a-2): a run of an App a person owns has no organization READER to fall back to; whoever manages that App (its
  // owner, an owner-role member) reads every run of it. Never `requireOrgRole` with a null id.
  if (run.organizationId === null) return managesPersonalAppOf(ctx, run.appId);
  try {
    await requireOrgRole(ctx, run.organizationId, 'READER');
    return true;
  } catch (err) {
    if (err instanceof GraphQLError && err.extensions?.code === 'FORBIDDEN') return false;
    throw err;
  }
}

/**
 * #5077 (F3a-2; cor:dmo:050:12): does this caller manage the App a person owns, as themself? The owner and an owner-role
 * member (`managesApp`), never an App key, an impersonated session, a run principal or an ambiguous actor
 * (`isRefusedPrincipal`), and never a platform admin (`managesApp` stops at a person's App). False for an organization's
 * App and for an App that is gone, so it can only widen a person's-run gate.
 */
export async function managesPersonalAppOf(ctx: Context, appId: string): Promise<boolean> {
  if (isRefusedPrincipal(ctx)) return false;
  const app = await ctx.db.app.findFirst({ where: { id: appId, deletedAt: null }, select: { id: true, organizationId: true, ownerUserId: true } });
  if (!app || app.organizationId !== null || app.ownerUserId === null) return false;
  return managesApp(ctx, app);
}

/**
 * #5077 (F3a-2, Q4, Petra; cor:dmo:050:12): the AppRun columns a platform admin who cancels a run of an App a person owns
 * gets back: its identity, owner, status, timestamps, budgets and spend. An ALLOWLIST: every other column, including one
 * added later, is withheld (`withheldRunContent`). `ADMIN_CANCEL_WITHHELD_RUN_FIELDS` names today's withheld columns, so
 * the classification pin can fail on a column that is in neither list.
 */
export const ADMIN_CANCEL_KEPT_RUN_FIELDS: ReadonlySet<string> = new Set([
  'id', 'organizationId', 'ownerUserId', 'appId', 'agentId', 'userId', 'triggerKind', 'triggerId', 'parentRunId', 'createdBy',
  'status', 'attempts', 'timeoutMs', 'publishedAt', 'startedAt', 'finishedAt', 'durationMs', 'createdAt',
  'budgetTokens', 'budgetActions', 'budgetTokensInitial', 'budgetActionsInitial', 'tokensSpent', 'actionsSpent', 'costMicroCents',
]);
export const ADMIN_CANCEL_WITHHELD_RUN_FIELDS: ReadonlySet<string> = new Set([
  'automationPin', 'entryNodeUrn', 'entryNodeId', 'eventData', 'data', 'hops', 'derivedLog', 'spawn', 'policy', 'curNodeUrn',
  'scopeSnapshot', 'registerSnapshot', 'failure',
]);

/**
 * The run with every column outside `ADMIN_CANCEL_KEPT_RUN_FIELDS` withheld: null, and `entryNodeUrn` '' (it is `String!`
 * in the SDL). The nested field resolvers gate themselves (`servedPrompt` on `canReadAppRun`, which refuses a platform
 * admin a person's run), so they disclose nothing either.
 */
function withheldRunContent<T extends Record<string, unknown>>(run: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(run)) out[key] = ADMIN_CANCEL_KEPT_RUN_FIELDS.has(key) ? value : null;
  out.entryNodeUrn = '';
  return out as T;
}

/**
 * #5037: a caller with no standing over a schedule or webhook (not even an org READER) is answered exactly as for an id that
 * names nothing, so the door is not an existence oracle for another org's id (the run-door concealment convention, #1577).
 * A caller who can read it keeps the door's own FORBIDDEN. Only the FORBIDDEN code is folded: any other error propagates.
 */
async function concealUnlessOrgReader(ctx: Context, entity: { organizationId: string; appId: string }, notFound: string): Promise<void> {
  // An App key of the entity's own App has standing over it (it is the entity's own principal): its refusal stays the door's.
  if (ctx.appId && ctx.appId === entity.appId) return;
  try {
    await requireOrgRole(ctx, entity.organizationId, 'READER');
  } catch (err) {
    if (err instanceof GraphQLError && err.extensions?.code === 'FORBIDDEN') {
      throw new GraphQLError(notFound, { extensions: { code: 'NOT_FOUND' } });
    }
    throw err;
  }
}

/**
 * Interactive / import MANUAL-run gate (#530, cor:acl). Ad-hoc runs
 * (`triggerAppRun`, `runTask(appRef:)`, `importNode(taskRef:)`) are the
 * end-user features these paths exist for, so — unlike schedules and webhooks,
 * which keep the stricter org-ADMIN gate (`requireScheduleAdmin`) — a run may be
 * triggered by anyone with a real relationship to the App:
 *   - a platform admin, or the App acting under its own key (`ctx.appId`),
 *   - an org ADMIN of the App's org,
 *   - an AppMember of the App, or
 *   - a user with an active AgentSubscription to one of the App's agents.
 * `mintAppRun` re-verifies the on-behalf-of *user* at launch (appRuns.ts); this
 * authorizes the *triggering caller*.
 */
async function requireManualRunAccess(ctx: Context, appRef: string) {
  const { id } = await resolveAppRef(ctx.db, appRef);
  const app = await ctx.db.app.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  if (!app) {
    throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
  }
  // #5077 (F3a-2; cor:dmo:050:12): an App a person owns, with the switch on, launches for its own key (no user) or for
  // whoever manages it as themself (the owner, an owner-role member). Nobody else: not an ordinary member or subscriber,
  // not a platform admin, not an impersonated session, a run principal or a user who only selected the App. With the
  // switch off, the gate below runs as on main and ends in main's refusal.
  if (app.organizationId === null && app.ownerUserId !== null && personalAppRunsEnabled()) {
    const pureAppKey = !ctx.userId && !!ctx.appId && ctx.appId === app.id;
    if (!pureAppKey && (isRefusedPrincipal(ctx) || !(await managesApp(ctx, app)))) throw authorizationDenied();
    return { id: app.id, owner: { userId: app.ownerUserId } as OwnerRef };
  }
  // Platform admin, or the App triggering under its own key.
  if (isPlatformAdmin(ctx) || ctx.appId === app.id) {
    // authorized — fall through to the shared organizationId guard below
  } else if (ctx.userId && (await hasAppRelationship(ctx.db, app.id, ctx.userId))) {
    // A user with a live relationship to the App (AppMember or active subscriber).
  } else {
    // Otherwise fall back to the owner-or-org-ADMIN gate: admits org admins
    // who aren't AppMembers (or the App's own owner-user), and yields the
    // standard typed Forbidden for callers with no relationship at all.
    await requireOwnerOrOrgRole(ctx, app, 'ADMIN');
  }
  // AppRun.organizationId is still a required non-null column — manual runs
  // aren't yet modeled for a user-owned App.
  if (!app.organizationId) {
    throw new GraphQLError('Manual runs are not supported for user-owned Apps yet.', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return { id: app.id, owner: { organizationId: app.organizationId } as OwnerRef };
}

/**
 * Validate that this caller may launch a MANUAL run for `entryNodeUrn` under
 * `appRef`, WITHOUT minting it: the interactive gate (#530), the App's liveness,
 * runAsSelf feasibility, and the same-org entry-node boundary (#531). Returns
 * the resolved App. Split out so a caller with a side effect to protect —
 * importNode's write (#533) — can fail on these prerequisites BEFORE the write,
 * then mint after. (mintAppRun's dynamic quota / on-behalf-of re-checks still
 * run at mint time.)
 */
export async function assertManualRunAllowed(
  ctx: Context,
  input: { appRef: string; entryNodeUrn: string; runAsSelf?: boolean | null; agentRef?: string | null },
): Promise<{ id: string; owner: OwnerRef; agentId: string | null }> {
  const app = await requireManualRunAccess(ctx, input.appRef);
  assertFullyQualifiedUrn(input.entryNodeUrn, 'node');
  // runAsSelf REQUIRES an authenticated user — surface it here (pre-write) too.
  const onBehalfOf = resolveRunAsSelf(ctx, input.runAsSelf);
  // When the run is on-behalf-of a user, mintAppRun re-verifies THAT user's live
  // App relationship at launch. Mirror it here so an authorized trigger-er who
  // lacks the on-behalf-of relationship (e.g. an org admin who isn't an
  // AppMember, importing into an owner-only memory) fails pre-write instead of
  // after the side effect (#566 review). Same predicate + error as mintAppRun.
  if (onBehalfOf && !(await hasAppRelationship(ctx.db, app.id, onBehalfOf))) {
    throw new GraphQLError(
      'The on-behalf-of user has no live relationship with this App.',
      { extensions: { code: 'RELATIONSHIP_MISSING' } },
    );
  }
  // Tenant boundary (#531 review, Copilot): a run resolves its entry node ONLY
  // within its own org (appRunDeps.loadEntry — cross-org reads are not a run
  // capability in v1). Reject a cross-org entry URN early rather than minting a
  // run guaranteed to fail in assembly. A not-yet-resolvable memory is left to
  // the executor's entry-not-found path (don't over-reject). Resolve the entry
  // memory the same way appRunDeps.loadEntry does (raw + canonical URN forms).
  const { memoryUrn } = splitNodeUrn(input.entryNodeUrn);
  const normalized = normalizeUrnForLookup(memoryUrn);
  const entryMem = await ctx.db.memory.findFirst({
    where: { OR: [{ urn: normalized }, { urn: legacyMemoryUrnToCanonical(normalized) }] },
    select: { organizationId: true, ownerUserId: true },
  });
  // #5077 (F3a-2): a person's App takes its entry from a memory that person owns (`isOwnedBy`: two persons' memories both
  // have a null organization, so never `!==` on it), refused with mint's own ENTRY_NOT_IN_ORG before any write. An
  // organization's App keeps main's comparison and refusal.
  if (entryMem && 'userId' in app.owner && !isOwnedBy(entryMem, app.owner)) {
    throw new GraphQLError('The entry node is not in a memory this App\'s owner owns.', { extensions: { code: 'ENTRY_NOT_IN_ORG' } });
  }
  if (entryMem && 'organizationId' in app.owner && entryMem.organizationId !== app.owner.organizationId) {
    throw new GraphQLError(
      'The entry node must belong to the same organization as the App.',
      { extensions: { code: 'BAD_USER_INPUT' } },
    );
  }
  // #2735 / cor:agt:040:10: which Agent the run is served as. Resolved here so
  // every refusal lands before a caller's write (importNode).
  return { ...app, agentId: await resolveManualRunAgent(ctx, app.id, input.agentRef) };
}

/**
 * The Agent a MANUAL run is served as (#2735, cor:agt:040:10; Holger's R1): the
 * named Agent, which must be installed in the App; else the App's single
 * installed Agent; else, with several and none named, `RUN_AGENT_REQUIRED`. An
 * App with no installed Agent yields null and keeps today's refusal at mint.
 */
async function resolveManualRunAgent(
  ctx: Context,
  appId: string,
  agentRef: string | null | undefined,
): Promise<string | null> {
  const named = await resolveInstalledAgent(ctx, appId, agentRef);
  if (named) return named;
  const installed = (await listAppInstallationsWithDerivedLicense(ctx.db,appId)).slice(0,2);
  if (installed.length > 1) {
    throw new GraphQLError('This App has several installed Agents: pass agentRef to name the one the run is served as.', {
      extensions: { code: 'RUN_AGENT_REQUIRED' },
    });
  }
  return installed[0]?.agentId ?? null;
}

/**
 * #3911 (V70, cor:agt:040:10): the Agent a schedule or webhook is created with, chosen exactly as a manual run chooses
 * it, but with no fall-through: an App with no installed Agent is refused here (`BOOT_PROMPT_NOT_SET`, the refusal a
 * run of it gets at mint) instead of storing a trigger that names none. Every refusal lands before any write.
 */
async function resolveTriggerAgent(
  ctx: Context,
  appId: string,
  agentRef: string | null | undefined,
): Promise<string> {
  const agentId = await resolveManualRunAgent(ctx, appId, agentRef);
  if (!agentId) throw bootPromptRefusal('BOOT_PROMPT_NOT_SET', { surface: 'run', agentName: '' });
  return agentId;
}

/**
 * Mint a MANUAL AppRun for an entry (task) node under an App — the shared
 * execute path behind the `triggerAppRun` mutation, `runTask(appRef:)` (#529),
 * and `importNode(taskRef:)` (#528). Authorized by the interactive gate (#530).
 * Maps a launch denial to a typed GraphQLError.
 */
/**
 * Mint a MANUAL run for an ALREADY-VALIDATED app (the object returned by
 * assertManualRunAllowed). Maps a launch denial to a typed GraphQLError. Split
 * from triggerManualRun so a caller that already asserted pre-write (importNode,
 * #533) can mint post-write WITHOUT re-running the gate — no double validation
 * (Copilot #566).
 */
export async function mintManualRun(
  ctx: Context,
  app: { id: string; owner: OwnerRef; agentId?: string | null },
  input: {
    entryNodeUrn: string;
    eventData?: Record<string, unknown> | null;
    runAsSelf?: boolean | null;
    aiConfigName?: string | null;
    budgetTokens?: number | null;
    budgetActions?: number | null;
  },
  options: { publish?: boolean } = {},
) {
  try {
    return await mintAppRun(ctx.db, {
      // #2737: a composed import publishes only after its outer transaction commits.
      publish: options.publish,
      // #5077: the App's owner as the manual gate resolved it, an organization or a person; never taken from the caller.
      owner: app.owner,
      appId: app.id,
      // #3689: passed through as resolved (no `?? null` default). None reaches mint's one typed refusal,
      // BOOT_PROMPT_NOT_SET (cor:agt:040:07); a stored run always names its Agent (cor:agt:010:01 rev 45).
      agentId: app.agentId,
      userId: resolveRunAsSelf(ctx, input.runAsSelf),
      triggerKind: 'MANUAL',
      consentPrincipal: ctx,
      ...triggerBudgetPatch(input),
      entryNodeUrn: input.entryNodeUrn,
      eventData: {
        ...(input.eventData ?? {}),
        ...(input.aiConfigName ? { __aiConfigName: input.aiConfigName } : {}),
      },
      createdBy: ctx.userId ?? ctx.clientId ?? null,
    });
  } catch (err) {
    if (err instanceof RunLaunchDeniedError) {
      throw new GraphQLError(err.message, { extensions: { code: err.code } });
    }
    throw err;
  }
}

export async function triggerManualRun(
  ctx: Context,
  input: {
    /** #5733: the caller's name for `eventData` in a refusal path (`args` on runTask); default `eventData`. */
    eventDataArg?: string;
    appRef: string;
    agentRef?: string | null;
    entryNodeUrn: string;
    eventData?: Record<string, unknown> | null;
    runAsSelf?: boolean | null;
    aiConfigName?: string | null;
    budgetTokens?: number | null;
    budgetActions?: number | null;
  },
) {
  const app = await assertManualRunAllowed(ctx, input);
  // #5733: after the run gate, before the run is minted and any quota is spent.
  assertNoReservedJsonKey({ [input.eventDataArg ?? 'eventData']: input.eventData });
  return mintManualRun(ctx, app, input);
}

/**
 * Resolve an agent ref (PK or URN) and require it INSTALLED in the App — a
 * foreign agent would leak its AI config into the walk (PR-493, Codex P1).
 * Returns the resolved agent id (null when no ref given).
 */
async function resolveInstalledAgent(
  ctx: Context,
  appId: string,
  agentRef: string | null | undefined,
): Promise<string | null> {
  // Empty string ≡ absent (the platform's '' -> absent convention from
  // PR-486): '' never silently clears or skips validation — clearing an
  // agent is expressed with an explicit null (PR-502 review).
  if (agentRef == null || agentRef.trim() === '') return null;
  // #1946 (Holger's ruling A, team chat #11863): "no such Agent" and "not
  // installed in this App" are ONE answer, with no id, so an App's admin
  // can't probe Agents outside it.
  const notInstalled = () => new GraphQLError('agentRef does not name an agent installed in this App.', {
    extensions: { code: 'BAD_USER_INPUT' },
  });
  let agentId: string;
  try {
    ({ id: agentId } = await resolveAgentRef(ctx.db, agentRef));
  } catch (e) {
    if (e instanceof AgentNotFoundError) throw notInstalled();
    throw e;
  }
  const installed = await isAgentInstalledForAppOperation(ctx.db,appId,agentId);
  if (!installed) throw notInstalled();
  return agentId;
}

export const appRunMutations = {
  /** Create a recurring trigger (org-ADMIN). nextRunAt is seeded from the validated cron. */
  createAgentSchedule: async (
    _: unknown,
    { input }: { input: CreateAgentScheduleInput },
    ctx: Context,
  ) => {
    const app = await requireScheduleAdmin(ctx, input.appRef);
    const budgets = triggerBudgetPatch(input);
    assertFullyQualifiedUrn(input.entryNodeUrn, 'node');
    const agentId = await resolveTriggerAgent(ctx, app.id, input.agentRef);
    const timezone = input.timezone?.trim() || 'UTC';
    // Exactly one of cron (recurring) / runAt (one-shot) — mirrors
    // chk_agent_schedule_cron_xor_run_at so the constraint never surfaces
    // as a raw DB error (#510).
    if ((input.cron == null) === (input.runAt == null)) {
      throw new GraphQLError('Provide exactly one of cron (recurring) or runAt (one-shot).', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    const nextRunAt = input.cron != null
      ? validatedCronNext(input.cron, timezone)
      : validatedRunAt(input.runAt as string);
    if (input.policy != null && parsePolicyLink(input.policy) == null) {
      throw new GraphQLError('policy must be { allow: string[] }.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    assertNoReservedJsonKey({ eventData: input.eventData, policy: input.policy }); // #5733: after the admin gate, before any write
    // Spec 049 Phase 3b: the trigger's scope — readable by the caller and owned
    // by this App's context; snapshotted onto each run at mint.
    const scopeId = input.scopeRef?.trim() ? await resolveScopeForTrigger(ctx, app.id, input.scopeRef) : null;
    // #2438: the setup pin resolves the entry — its entryId is the stable key. The unadopted marker carries none (⇒ null: an
    // unresolvable entry keeps the URN path; D20 records the setup failure).
    const entryIdOf = (pin: unknown): string | null => pin != null && typeof pin === 'object' && 'entryId' in pin
      ? (pin as { entryId: string }).entryId : null;
    const create = (db: Pick<Context['db'], 'agentSchedule'>, automationPin: unknown, entryNodeId: string | null) => db.agentSchedule.create({
      data: {
        id: generateId(),
        organizationId: app.organizationId,
        appId: app.id,
        agentId,
        scopeId,
        // v1: a schedule runs on behalf of its CREATOR or nobody — never a
        // third party (delegating another user's authority needs the rule
        // language; cor:agt:010:01 tunable).
        userId: resolveRunAsSelf(ctx, input.runAsSelf),
        name: input.name,
        cron: input.cron ?? null,
        runAt: input.runAt != null ? validatedRunAt(input.runAt) : null,
        timezone,
        entryNodeUrn: input.entryNodeUrn,
        entryNodeId,
        automationPin: automationPin as never,
        ...budgets,
        eventData: (input.eventData ?? undefined) as never,
        policy: (input.policy ?? undefined) as never,
        aiConfigName: input.aiConfigName ?? null,
        enabled: input.enabled ?? true,
        nextRunAt,
        createdBy: ctx.userId ?? ctx.clientId ?? null,
      },
    });
    // #3483 (cor:agt:010:01 rev 46): a worker-bound caller needs a live, signed `schedule.create` grant for this entry node,
    // spent in the same transaction as the create. Off (the default), or for a person, this is main's single write.
    // The caller's own authority is re-judged inside the spend's transaction behind the shared authority anchors (gate
    // 6756824828 item 5, as the webhook door does), so an ADMIN membership revoked before the spend commits refuses and spends
    // nothing; then the consent is captured, the grant admitted and spent (the last lock), and the row written.
    if (workerTriggerGrantEnforced() && await workerBoundActor(ctx)) {
      return withAuthorizedTx(
        ctx,
        [{ kind: 'org', id: app.organizationId }, { kind: 'app', id: app.id },
          { kind: 'agent' as const, id: agentId }],
        async (txCtx) => {
          const currentApp = await requireScheduleAdmin(txCtx, input.appRef);
          if (currentApp.id !== app.id || currentApp.organizationId !== app.organizationId) {
            throw new Error('App scope changed; retry schedule creation');
          }
          if (await resolveTriggerAgent(txCtx, app.id, input.agentRef) !== agentId) {
            throw new Error('Agent changed; retry schedule creation');
          }
          if (input.scopeRef?.trim()) await resolveScopeForTrigger(txCtx, app.id, input.scopeRef);
        },
        async (tx, txCtx) => {
          const automationPin = await captureSetupConsent(tx as never, app.id, resolveRunAsSelf(ctx, input.runAsSelf), input.entryNodeUrn, { organizationId: app.organizationId }, txCtx, configSelection({ ...input, agentId }));
          const entryNodeId = entryIdOf(automationPin);
          await admitWorkerTrigger(tx, txCtx, { appId: app.id, action: 'schedule.create', entryNodeId });
          return create(tx, automationPin, entryNodeId);
        },
      );
    }
    const automationPin = await captureSetupConsent(ctx.db, app.id, resolveRunAsSelf(ctx, input.runAsSelf), input.entryNodeUrn, { organizationId: app.organizationId }, ctx, configSelection({ ...input, agentId }));
    return create(ctx.db, automationPin, entryIdOf(automationPin));
  },

  /** Org-ADMIN update; stored run-as authority requires its owner except for an exact stop-only edit (#1643). */
  updateAgentSchedule: async (
    _: unknown,
    { id, input }: { id: string; input: Partial<CreateAgentScheduleInput> },
    ctx: Context,
  ) => {
    const observed = await ctx.db.agentSchedule.findFirst({
      where: { id, deletedAt: null },
    });
    if (!observed) throw new GraphQLError('Schedule not found.', { extensions: { code: 'NOT_FOUND' } });
    await concealUnlessOrgReader(ctx, observed, 'Schedule not found.');
    await requireOrgRole(ctx, observed.organizationId, 'ADMIN');
    // The adjudicated stop-only exception cannot carry any authority-changing field.
    const disableOnly = input.enabled === false && Object.keys(input).every(key => key === 'enabled');
    if (!disableOnly || ctx.impersonation) requireStoredRunOwner(ctx, observed.userId);
    let existing = observed;
    return withAuthorizedTx(
      ctx,
      [{ kind: 'org', id: observed.organizationId }, { kind: 'app', id: observed.appId }],
      async (txCtx) => {
        const current = await txCtx.db.agentSchedule.findFirst({ where: { id, deletedAt: null } });
        if (!current || current.appId !== observed.appId || current.organizationId !== observed.organizationId) {
          throw new GraphQLError('Schedule not found.', { extensions: { code: 'NOT_FOUND' } });
        }
        await requireOrgRole(txCtx, current.organizationId, 'ADMIN');
        if (!disableOnly || txCtx.impersonation) requireStoredRunOwner(txCtx, current.userId);
        const userId = input.runAsSelf != null ? resolveRunAsSelf(txCtx, input.runAsSelf) : current.userId;
        if (!disableOnly) await requireRunIdentityRelationship(txCtx, current.appId, userId);
        existing = current;
      },
      async (tx, txCtx) => {
        const timezone = input.timezone?.trim() || existing.timezone;
        // Mode transitions (#510): providing cron switches to recurring (clears
        // runAt); providing runAt switches to one-shot (clears cron). Both in
        // one call is ambiguous. A timezone-only change recomputes only for
        // recurring schedules — a one-shot's runAt is an absolute instant.
        if (input.cron != null && input.runAt != null) {
          throw new GraphQLError('Provide at most one of cron (recurring) or runAt (one-shot).', {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        let modeFields: { cron?: string | null; runAt?: Date | null; nextRunAt?: Date } = {};
        if (input.cron != null) {
          modeFields = { cron: input.cron, runAt: null, nextRunAt: validatedCronNext(input.cron, timezone) };
        } else if (input.runAt != null) {
          const at = validatedRunAt(input.runAt);
          modeFields = { cron: null, runAt: at, nextRunAt: at };
        } else if (input.timezone != null && existing.cron != null) {
          modeFields = { nextRunAt: validatedCronNext(existing.cron, timezone) };
        }
        if (input.entryNodeUrn != null) assertFullyQualifiedUrn(input.entryNodeUrn, 'node');
        // agentRef semantics on update: undefined/'' = no change (''≡absent),
        // null = clear the agent, string = set (validated as installed).
        let agentId =
          input.agentRef !== undefined && input.agentRef !== ''
            ? await resolveInstalledAgent(txCtx, existing.appId, input.agentRef)
            : undefined;
        // #3911 (V71): a row the migration disabled for want of an Agent cannot be re-enabled until one is named. The
        // edit is judged as a creation is (V70): the App's single installed Agent is recorded, else RUN_AGENT_REQUIRED
        // (several) or BOOT_PROMPT_NOT_SET (none), before any write. A row that already names an Agent is untouched.
        // The guard judges the row AS IT WILL BE: an edit that leaves an enabled schedule with no Agent is refused the
        // same way, so `agentRef: null` (clear) on an enabled row, alone or with `enabled: true`, cannot recreate the state.
        // Clearing the Agent together with `enabled: false` stays allowed (a disabled null-agent row is the V71 state).
        // Only the two edits that can PRODUCE the state are judged (turning it on, or clearing the Agent); an unrelated edit
        // (a rename) of a row already in that state is not refused.
        if ((input.enabled ?? existing.enabled) && (input.enabled === true || input.agentRef === null)
          && (agentId === undefined ? existing.agentId : agentId) == null) {
          agentId = await resolveTriggerAgent(txCtx, existing.appId, null);
        }
        if (input.policy != null && parsePolicyLink(input.policy) == null) {
          throw new GraphQLError('policy must be { allow: string[] }.', {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        // #5733: judged inside the transaction after the gates were re-run, before the consent capture and the update.
        assertNoReservedJsonKey({ eventData: input.eventData, policy: input.policy });
        // Spec 049: a ref sets the scope, an empty string clears it (⇒ `app`),
        // omitted leaves it — the agentRef convention above.
        const scopeId =
          input.scopeRef === undefined || input.scopeRef === null
            ? undefined
            : input.scopeRef.trim() === ''
              ? null
              : await resolveScopeForTrigger(txCtx, existing.appId, input.scopeRef);
        const recapture = input.entryNodeUrn != null || input.runAsSelf != null || input.aiConfigName !== undefined || agentId !== undefined
          ? await captureSetupConsent(tx as never, existing.appId,
            input.runAsSelf != null ? resolveRunAsSelf(txCtx, input.runAsSelf) : existing.userId,
            // #2438 BLIND P2 (Andi): with no new entry supplied, capture by
            // the stamped id — after a rename the stored URN is stale, and
            // re-capturing it would break a working schedule's consent.
            input.entryNodeUrn ?? existing.entryNodeId ?? existing.entryNodeUrn, { organizationId: existing.organizationId }, txCtx, configSelection({ ...existing, ...input, agentId: agentId === undefined ? existing.agentId : agentId })).then(consent => ({
            // #2438: a re-captured setup pin re-stamps the entry id with
            // it (the marker's absent entryId clears to null only when the
            // entry itself no longer resolves — the URN path takes over).
            automationPin: consent as never,
            entryNodeId: consent != null && typeof consent === 'object' && 'entryId' in consent ? (consent as { entryId: string }).entryId : null,
          }))
          : null;
        // #3483: an edit that re-captures the automation (entry node, run-as-self, AI configuration or Agent) needs the
        // create's grant, for the entry node the edit leaves (cor:agt:010:01 rev 46; which action is Open there: built as
        // `schedule.create`). The schedule row is already held; the grant is the last lock. Other edits are unchanged.
        if (recapture) await admitWorkerTrigger(tx, txCtx, { appId: existing.appId, action: 'schedule.create', entryNodeId: recapture.entryNodeId });
        return tx.agentSchedule.update({
          where: { id },
          data: {
            ...triggerBudgetPatch(input),
            ...(input.name != null ? { name: input.name } : {}),
            ...modeFields,
            ...(input.timezone != null ? { timezone } : {}),
            ...(input.entryNodeUrn != null ? { entryNodeUrn: input.entryNodeUrn } : {}),
            ...(recapture ?? {}),
            ...(input.eventData !== undefined ? { eventData: input.eventData as never } : {}),
            ...(input.policy !== undefined ? { policy: input.policy as never } : {}),
            ...(input.aiConfigName !== undefined ? { aiConfigName: input.aiConfigName } : {}),
            ...(input.enabled != null ? { enabled: input.enabled } : {}),
            ...(input.runAsSelf != null ? { userId: resolveRunAsSelf(txCtx, input.runAsSelf) } : {}),
            ...(agentId !== undefined ? { agentId } : {}),
            ...(scopeId !== undefined ? { scopeId } : {}),
            updatedBy: txCtx.userId ?? txCtx.clientId ?? null,
          },
        });
      },
      { afterLock: async (tx) => {
        await tx.$queryRaw`SELECT id FROM agent_schedules WHERE id = ${id} FOR UPDATE`;
      } },
    );
  },

  /** Soft-delete + disable (org-ADMIN). */
  deleteAgentSchedule: async (_: unknown, { id }: { id: string }, ctx: Context) => {
    const existing = await ctx.db.agentSchedule.findFirst({ where: { id, deletedAt: null } });
    if (!existing) throw new GraphQLError('Schedule not found.', { extensions: { code: 'NOT_FOUND' } });
    await concealUnlessOrgReader(ctx, existing, 'Schedule not found.');
    await requireOrgRole(ctx, existing.organizationId, 'ADMIN');
    await ctx.db.agentSchedule.update({
      where: { id },
      data: { deletedAt: new Date(), deletedBy: ctx.userId ?? ctx.clientId ?? null, enabled: false },
    });
    return true;
  },

  /** MANUAL trigger — the §4 sequence for an ad-hoc run (also the demo path). */
  triggerAppRun: async (
    _: unknown,
    {
      input,
    }: {
      input: {
        appRef: string;
        agentRef?: string | null;
        entryNodeUrn: string;
        eventData?: Record<string, unknown> | null;
        runAsSelf?: boolean | null;
        aiConfigName?: string | null;
    budgetTokens?: number | null;
    budgetActions?: number | null;
      };
    },
    ctx: Context,
  ) => triggerManualRun(ctx, input),

  /** The kill switch's manual handle (cor:agt:010:02). */
  cancelAppRun: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    // #4141: PK or URN. The shape check is local to this door (a ref that cannot name a run is a caller error); a
    // well-shaped miss, an ambiguous legacy ref and a run that does not exist all answer today's NOT_FOUND. Only a
    // resolver miss is folded: a database fault propagates. The RESOLVED id feeds every statement below.
    assertAppRunRefShape(ref);
    let id: string;
    try {
      ({ id } = await resolveAppRunRef(ctx.db, ref));
    } catch (error) {
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      throw new GraphQLError('Run not found.', { extensions: { code: 'NOT_FOUND' } });
    }
    const run = await ctx.db.appRun.findUnique({ where: { id } });
    if (!run) throw new GraphQLError('Run not found.', { extensions: { code: 'NOT_FOUND' } });
    // #5077 (F3a-2; cor:dmo:050:12): a run of an App a person owns is cancelled by whoever manages that App as themself
    // (the owner, an owner-role member), who gets the full run back, and by a platform admin as themself (the kill switch,
    // cor:agt:010:02), who gets the run with its content withheld (Q4), since a platform admin never reads a person's run.
    // A caller who may read the run but not cancel it (the App's own key, a member's own run) is FORBIDDEN; anyone else is
    // answered as for a run that does not exist.
    let masked = false;
    if (run.organizationId === null) {
      if (!(await managesPersonalAppOf(ctx, run.appId))) {
        if (isPlatformAdmin(ctx) && !isRefusedPrincipal(ctx)) masked = true;
        else if (await canReadAppRun(ctx, run)) throw authorizationDenied();
        else throw new GraphQLError('Run not found.', { extensions: { code: 'NOT_FOUND' } });
      }
    } else {
      // #5037: a caller who cannot read the run is answered as for a run that does not exist.
      if (!(await canReadAppRun(ctx, run))) throw new GraphQLError('Run not found.', { extensions: { code: 'NOT_FOUND' } });
      await requireOrgRole(ctx, run.organizationId, 'ADMIN');
    }
    const cancelled = await ctx.db.appRun.updateMany({
      where: { id, status: { in: ['PENDING', 'RUNNING'] } },
      data: { status: 'CANCELLED', finishedAt: new Date(), failure: { code: 'CANCELLED' } },
    });
    if (cancelled.count === 1) {
      // A cancelled LAST child must still fire its parent's spawn callback —
      // without this, the fan-out digest waits forever (plan-spawn D-SP-4).
      await handleSpawnCompletion(ctx.db, id).catch((err) =>
        console.error(`[spawn] completion handling failed for cancelled ${id}:`, err),
      );
    }
    const after = await ctx.db.appRun.findUniqueOrThrow({ where: { id } });
    return masked ? withheldRunContent(after) : after;
  },

  /**
   * Create a webhook trigger (D-2026-05-02). Returns the full URL path and
   * the platform token — the token is shown ONCE; rotate to get a new one.
   */
  createAgentWebhook: async (
    _: unknown,
    {
      input,
    }: {
      input: {
        appRef: string;
        name: string;
        entryNodeUrn: string;
        agentRef?: string | null;
        runAsSelf?: boolean | null;
        argsSchema?: Record<string, unknown> | null;
        eventData?: Record<string, unknown> | null;
        policy?: unknown;
        aiConfigName?: string | null;
    budgetTokens?: number | null;
    budgetActions?: number | null;
        enabled?: boolean | null;
        scopeRef?: string | null;
      };
    },
    ctx: Context,
  ) => {
    const app = await requireScheduleAdmin(ctx, input.appRef);
    const budgets = triggerBudgetPatch(input);
    assertFullyQualifiedUrn(input.entryNodeUrn, 'node');
    const agentId = await resolveTriggerAgent(ctx, app.id, input.agentRef);
    const scopeId = input.scopeRef?.trim() ? await resolveScopeForTrigger(ctx, app.id, input.scopeRef) : null;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.name)) {
      throw new GraphQLError('Webhook name must be lowercase alphanumeric/dash, 1-64 chars.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    if (input.policy != null && parsePolicyLink(input.policy) == null) {
      throw new GraphQLError('policy must be { allow: string[] }.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    // #5733: after the admin gate, before the transaction writes anything.
    assertNoReservedJsonKey({ argsSchema: input.argsSchema, eventData: input.eventData, policy: input.policy });
    const webhook = await withAuthorizedTx(
      ctx,
      [{ kind: 'org', id: app.organizationId }, { kind: 'app', id: app.id },
        { kind: 'agent' as const, id: agentId }],
      async (txCtx) => {
        const currentApp = await requireScheduleAdmin(txCtx, input.appRef);
        if (currentApp.id !== app.id || currentApp.organizationId !== app.organizationId) {
          throw new Error('App scope changed; retry webhook creation');
        }
        if (await resolveTriggerAgent(txCtx, app.id, input.agentRef) !== agentId) {
          throw new Error('Agent changed; retry webhook creation');
        }
        if (input.scopeRef?.trim()) await resolveScopeForTrigger(txCtx, app.id, input.scopeRef);
      },
      async (tx) => {
        // #2438: stamp the entry's stable id from the setup pin's own
        // resolution (same as createAgentSchedule); null on the unadopted
        // marker — that row keeps the URN path.
        const consent = await captureSetupConsent(tx as never, app.id, resolveRunAsSelf(ctx, input.runAsSelf), input.entryNodeUrn, { organizationId: app.organizationId }, ctx, configSelection({ ...input, agentId }));
        // #3483: a worker-bound caller spends a live, signed `webhook.create` grant for this entry node here, the last lock.
        await admitWorkerTrigger(tx, ctx, {
          appId: app.id, action: 'webhook.create',
          entryNodeId: consent != null && typeof consent === 'object' && 'entryId' in consent ? (consent as { entryId: string }).entryId : null,
        });
        return tx.agentWebhook.create({
        data: {
        id: generateId(),
        organizationId: app.organizationId,
        appId: app.id,
        agentId,
        userId: resolveRunAsSelf(ctx, input.runAsSelf),
        scopeId,
        name: input.name,
        secret: generateWebhookSecret(),
        argsSchema: (input.argsSchema ?? undefined) as never,
        automationPin: consent as never,
        entryNodeUrn: input.entryNodeUrn,
        entryNodeId: consent != null && typeof consent === 'object' && 'entryId' in consent
          ? (consent as { entryId: string }).entryId : null,
        ...budgets,
        eventData: (input.eventData ?? undefined) as never,
        policy: (input.policy ?? undefined) as never,
        aiConfigName: input.aiConfigName ?? null,
        enabled: input.enabled ?? true,
        createdBy: ctx.userId ?? ctx.clientId ?? null,
        },
      });
      },
      { afterLock: async (tx) => {
        await tx.$queryRaw`SELECT id FROM apps WHERE id = ${app.id} FOR SHARE`;
      } },
    );
    const token = await mintWebhookPlatformToken(webhook.id);
    return { webhook, path: `/hooks/${webhook.secret}/${webhook.name}`, token };
  },

  /** Rotate credentials; a stored run-as identity additionally requires its strict owner (#1643). */
  rotateAgentWebhook: async (_: unknown, { id }: { id: string }, ctx: Context) => {
    const existing = await ctx.db.agentWebhook.findFirst({ where: { id, deletedAt: null } });
    if (!existing) throw new GraphQLError('Webhook not found.', { extensions: { code: 'NOT_FOUND' } });
    // #5037: before the person-only refusal below, so no caller class tells a foreign id from a missing one.
    await concealUnlessOrgReader(ctx, existing, 'Webhook not found.');
    // #3511 (ruling 0177, cor:dmo:050:12 r40): person-only, decided before any secret or token is minted, with the
    // door's existing non-admin refusal.
    await requirePersonOnlyAct(ctx, 'agent-webhook.rotate', authorizationDenied);
    await requireOrgRole(ctx, existing.organizationId, 'ADMIN');
    requireStoredRunOwner(ctx, existing.userId);
    const webhook = await withAuthorizedTx(
      ctx,
      [{ kind: 'org', id: existing.organizationId }, { kind: 'app', id: existing.appId }],
      async (txCtx) => {
        await requirePersonOnlyAct(txCtx, 'agent-webhook.rotate', authorizationDenied);
        await requireOrgRole(txCtx, existing.organizationId, 'ADMIN');
        const current = await txCtx.db.agentWebhook.findFirst({ where: { id, deletedAt: null } });
        if (!current || current.appId !== existing.appId || current.organizationId !== existing.organizationId) {
          throw new GraphQLError('Webhook not found.', { extensions: { code: 'NOT_FOUND' } });
        }
        requireStoredRunOwner(txCtx, current.userId);
        await requireRunIdentityRelationship(txCtx, current.appId, current.userId);
      },
      (tx) => tx.agentWebhook.update({
        where: { id },
        data: { secret: generateWebhookSecret(), updatedBy: ctx.userId ?? ctx.clientId ?? null },
      }),
      { afterLock: async (tx) => {
        await tx.$queryRaw`SELECT id FROM agent_webhooks WHERE id = ${id} FOR UPDATE`;
      } },
    );
    const token = await mintWebhookPlatformToken(webhook.id);
    return { webhook, path: `/hooks/${webhook.secret}/${webhook.name}`, token };
  },

  deleteAgentWebhook: async (_: unknown, { id }: { id: string }, ctx: Context) => {
    const existing = await ctx.db.agentWebhook.findFirst({ where: { id, deletedAt: null } });
    if (!existing) throw new GraphQLError('Webhook not found.', { extensions: { code: 'NOT_FOUND' } });
    await concealUnlessOrgReader(ctx, existing, 'Webhook not found.');
    await requireOrgRole(ctx, existing.organizationId, 'ADMIN');
    await withAuthorizedTx(
      ctx,
      [{ kind: 'org', id: existing.organizationId }, { kind: 'app', id: existing.appId }],
      async (txCtx) => {
        await requireOrgRole(txCtx, existing.organizationId, 'ADMIN');
      },
      (tx) => tx.agentWebhook.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date(), deletedBy: ctx.userId ?? ctx.clientId ?? null, enabled: false },
      }),
      { lockMode: 'exclusive', afterLock: async (tx) => {
        await tx.$queryRaw`SELECT id FROM agent_webhooks WHERE id = ${id} FOR UPDATE`;
      } },
    );
    return true;
  },

  /**
   * Mint tickets into the org ledger (hrn:node:hadronmemory.com:specs:cor:acl:050:04).
   * Org-ADMIN only; `note` keeps the ledger legible ("where did they go?").
   */
  mintActionTickets: async (
    _: unknown,
    {
      input,
    }: {
      input: { orgRef: string; appRef?: string | null; action: string; count: number; note?: string | null; expiresAt?: string | null };
    },
    ctx: Context,
  ) => {
    const { id: organizationId } = await resolveOrgRef(ctx.db, input.orgRef);
    await requireOrgRole(ctx, organizationId, 'ADMIN');
    // appRef must name an app IN this org — cross-org tickets would be
    // unconsumable dead rows (consumeActionTicket queries by org+app) and
    // an org-ADMIN must not mint against foreign apps (PR-502 review,
    // Gemini high + Copilot). ''≡absent per the platform convention.
    let appId: string | null = null;
    if (input.appRef && input.appRef.trim() !== '') {
      const id = await resolveAppRefOrNotFound(ctx, input.appRef);
      const app = await ctx.db.app.findFirst({
        where: { id, organizationId, deletedAt: null },
        select: { id: true },
      });
      if (!app) {
        // Denied ≡ not-found (non-disclosure posture, cor:api:120:01).
        throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
      }
      appId = app.id;
    }
    if (input.action !== 'comm.outbound' && input.action !== 'secret.use') {
      throw new GraphQLError('Unknown ticket action class.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    const count = Math.min(Math.max(input.count, 1), 1000);
    const mintedBy = ctx.userId ?? ctx.clientId ?? 'unknown';
    let expiresAt: Date | null = null;
    if (input.expiresAt) {
      expiresAt = new Date(input.expiresAt);
      if (Number.isNaN(expiresAt.getTime())) {
        throw new GraphQLError(`Invalid expiresAt "${input.expiresAt}" — use an ISO-8601 date.`, {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
    }
    await ctx.db.actionTicket.createMany({
      data: Array.from({ length: count }, () => ({
        id: generateId(),
        organizationId,
        appId,
        action: input.action,
        mintedBy,
        note: input.note ?? null,
        expiresAt,
      })),
    });
    return count;
  },

  /**
   * Set the STORED (enforced) quota limit for a scope × action (#510) —
   * the operator dial that previously required psql. Org-ADMIN; an app
   * scope must belong to the org (same posture as mintActionTickets).
   */
  setQuotaLimit: async (
    _: unknown,
    {
      input,
    }: {
      input: { orgRef?: string | null; appRef?: string | null; userRef?: string | null; action: string; limit: number };
    },
    ctx: Context,
  ) => {
    const { target } = await resolveQuotaScopes(ctx, input);
    if (
      input.action !== 'run.execute' &&
      input.action !== 'llm.tokens' &&
      input.action !== 'sms.send' &&
      input.action !== 'email.send'
    ) {
      throw new GraphQLError('action must be run.execute, llm.tokens, sms.send, or email.send.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    // Cap at int32 — the column is a 4-byte Int; beyond it Postgres would
    // overflow into a raw 500 (PR-512 review).
    if (!Number.isInteger(input.limit) || input.limit < 0 || input.limit > 2_147_483_647) {
      throw new GraphQLError('limit must be a non-negative 32-bit integer (0 = pause the scope).', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    const { scopeKind, scopeId } = target;
    const before = await ctx.db.quotaCounter.findFirst({
      where: { scopeKind, scopeId, action: input.action, window: 'day' },
      select: { limit: true },
    });
    await setQuotaLimitKernel(ctx.db, scopeKind, scopeId, input.action, input.limit);
    // Ids and numbers only.
    console.info(
      JSON.stringify({
        event: 'quota.limit.changed',
        actor: ctx.userId ?? null,
        scopeKind,
        scopeId,
        action: input.action,
        oldLimit: before?.limit ?? null,
        newLimit: input.limit,
      }),
    );
    return ctx.db.quotaCounter.findFirstOrThrow({
      where: { scopeKind, scopeId, action: input.action, window: 'day' },
    });
  },

  /**
   * Author the caller's OWN user-layer policy link (cor:acl:040:02, #510):
   * constrains every future run made on-behalf-of this user. Pass null to
   * remove the link (= no restriction). Self-service by design — a user's
   * link belongs to the user, not to an org admin.
   */
  updateMyPolicy: async (_: unknown, { policy }: { policy?: unknown }, ctx: Context) => {
    if (!ctx.userId) {
      throw new GraphQLError('updateMyPolicy requires an authenticated user.', {
        extensions: { code: 'UNAUTHENTICATED' },
      });
    }
    if (policy != null && parsePolicyLink(policy) == null) {
      throw new GraphQLError('policy must be { allow: string[] } or null.', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    assertNoReservedJsonKey({ policy }); // #5733
    return ctx.db.user.update({
      where: { id: ctx.userId },
      data: { policy: (policy ?? null) as never },
    });
  },
};

export const appRunQueries = {
  /**
   * #3457 (Refs #2435): what a schedule would do, before it exists. Same authority as createAgentSchedule (org-ADMIN,
   * checked first, before any node or Agent read) and the same pin: it comes from captureSetupOutcome, the call create
   * stores its consent from, so previewed hash === the created schedule's automationApproval.hash while the graph is
   * unchanged. Writes nothing. An entry create would store as UNADOPTED is a typed result (reason split as the marker's),
   * not an error; admin, App, Agent and timing refusals are create's own errors.
   */
  previewAgentSchedule: async (
    _: unknown,
    { input }: { input: PreviewAgentScheduleInput },
    ctx: Context,
  ) => {
    const app = await requireScheduleAdmin(ctx, input.appRef);
    const budgets = triggerBudgetPatch(input);
    assertFullyQualifiedUrn(input.entryNodeUrn, 'node');
    const agentId = await resolveInstalledAgent(ctx, app.id, input.agentRef);
    const timezone = input.timezone?.trim() || 'UTC';
    if ((input.cron == null) === (input.runAt == null)) {
      throw new GraphQLError('Provide exactly one of cron (recurring) or runAt (one-shot).', {
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    if (input.cron != null) validatedCronNext(input.cron, timezone);
    const runAt = input.runAt != null ? validatedRunAt(input.runAt) : null;
    const outcome = await captureSetupOutcome(ctx.db, app.id, resolveRunAsSelf(ctx, input.runAsSelf), input.entryNodeUrn, { organizationId: app.organizationId }, ctx, configSelection({ ...input, agentId }));
    // #3483 row 10: a worker-bound caller whose create would be refused for want of a grant is told so, with no hash. No
    // lock, no spend. Off (the default), or for a person, this reads nothing.
    if (!await workerTriggerWouldBeAdmitted(ctx, { appId: app.id, action: 'schedule.create', entryNodeId: outcome.adoptable ? outcome.pin.entryId : null })) {
      return { outcome: 'GRANT_REQUIRED', hash: null, summary: null, reason: null };
    }
    if (!outcome.adoptable) {
      return { outcome: 'CANNOT_BE_ADOPTED', hash: null, summary: null, reason: outcome.marker.reason === 'MEMORY_UNREADABLE' ? 'MEMORY_UNREADABLE' : 'OTHER' };
    }
    const summary = summarizeAutomation(outcome.pin, {
      kind: 'SCHEDULE',
      budgets,
      schedule: { cron: input.cron ?? null, timezone, runAt, enabled: input.enabled ?? true },
    });
    return { outcome: 'ADOPTABLE', hash: outcome.pin.hash, summary, reason: null };
  },

  /** Paginated schedules for an App (org-ADMIN; cor:api:120 envelope). */
  agentSchedules: async (
    _: unknown,
    { appRef, limit, offset }: { appRef: string; limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => {
    const app = await requireScheduleAdmin(ctx, appRef);
    const where = { appId: app.id, deletedAt: null };
    const take = Math.min(Math.max(limit ?? 20, 1), 200);
    const [items, total] = await Promise.all([
      ctx.db.agentSchedule.findMany({ where, orderBy: { createdAt: 'desc' }, take, skip: Math.max(0, offset ?? 0) }),
      ctx.db.agentSchedule.count({ where }),
    ]);
    return { items, total };
  },

  /** The audit surface: what ran, why, what it cost (cor:agt:010:02). */
  appRuns: async (
    _: unknown,
    {
      appRef,
      orgRef,
      status,
      statuses,
      parentRunRef,
      sortBy,
      sortDir,
      limit,
      offset,
    }: {
      appRef?: string | null;
      orgRef?: string | null;
      /** @deprecated #836 — superseded by `statuses`; still accepted for one release. */
      status?: string | null;
      statuses?: string[] | null;
      parentRunRef?: string | null;
      sortBy?: AppRunSortField | null;
      sortDir?: 'asc' | 'desc' | null;
      limit?: number | null;
      offset?: number | null;
    },
    ctx: Context,
  ) => {
    let organizationId = ctx.organizationId ?? null;
    let appId: string | null = null;
    if (orgRef) ({ id: organizationId } = await resolveOrgRef(ctx.db, orgRef));
    if (appRef) {
      // ref dispatch (was raw-PK-only — the refactor also makes URNs work here)
      appId = await resolveAppRefOrNotFound(ctx, appRef);
      const app = await ctx.db.app.findFirst({
        // When orgRef was ALSO given, scope the app to that org — a mismatch
        // is NOT_FOUND rather than orgRef being silently overridden by the
        // app's org (PR-502 review; non-disclosure posture preserved).
        where: { id: appId, deletedAt: null, ...(orgRef ? { organizationId: organizationId as string } : {}) },
      });
      if (!app) throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
      organizationId = app.organizationId;
    }
    if (!organizationId) {
      throw new GraphQLError('Provide appRef or orgRef.', { extensions: { code: 'BAD_USER_INPUT' } });
    }
    if (!isPlatformAdmin(ctx)) {
      try {
        await requireOrgRole(ctx, organizationId, 'READER');
      } catch {
        // Denied ≡ not-found (no existence oracle for foreign apps/orgs —
        // PR-493 review; cor:api:120:01 non-disclosure posture).
        throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
      }
    }
    // #4141: `parentRunRef` is a run PK or an hrn:apprun URN, resolved AFTER the org READER gate. Tri-state kept:
    // omitted = no filter, null = top-level runs only, a ref = that run's children. A ref that cannot name a run is a
    // shape error (BAD_USER_INPUT, pure and local: no run is looked up); a well-shaped ref that names no run, an
    // ambiguous legacy ref and a run outside this scope all answer the SAME exactly-empty page. Only a resolver miss
    // folds: a database fault propagates. The RESOLVED id feeds the filter, never the URN.
    let parentRunId = parentRunRef; // undefined and null pass through; a ref is replaced by the id it resolves to
    if (parentRunRef !== undefined && parentRunRef !== null) {
      assertAppRunRefShape(parentRunRef);
      try {
        parentRunId = (await resolveAppRunRef(ctx.db, parentRunRef)).id;
      } catch (error) {
        if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
        return { items: [], total: 0 };
      }
    }
    const where = {
      organizationId,
      ...(appId ? { appId } : {}),
      ...buildStatusFilter(status, statuses),
      // Fan-out children of one parent (#548; index from PR-547). Rides the
      // same org/app authorization — the org scope already applies above.
      ...(parentRunId !== undefined ? { parentRunId } : {}),
    };
    const take = Math.min(Math.max(limit ?? 20, 1), 200);
    const [items, total] = await Promise.all([
      ctx.db.appRun.findMany({
        where,
        orderBy: buildAppRunOrderBy(sortBy, sortDir),
        take,
        skip: Math.max(0, offset ?? 0),
      }),
      ctx.db.appRun.count({ where }),
    ]);
    return { items, total };
  },

  agentWebhooks: async (
    _: unknown,
    { appRef, limit, offset }: { appRef: string; limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => {
    const app = await requireScheduleAdmin(ctx, appRef);
    const where = { appId: app.id, deletedAt: null };
    const take = Math.min(Math.max(limit ?? 20, 1), 200);
    const [items, total] = await Promise.all([
      ctx.db.agentWebhook.findMany({ where, orderBy: { createdAt: 'desc' }, take, skip: Math.max(0, offset ?? 0) }),
      ctx.db.agentWebhook.count({ where }),
    ]);
    // The secret is intentionally NOT part of the GraphQL type (leak surface);
    // the URL is only shown at create/rotate time.
    return { items, total };
  },

  /** The ticket ledger (cor:acl:050:04): where did they all go? */
  actionTickets: async (
    _: unknown,
    { orgRef, limit, offset }: { orgRef: string; limit?: number | null; offset?: number | null },
    ctx: Context,
  ) => {
    const { id: organizationId } = await resolveOrgRef(ctx.db, orgRef);
    await requireOrgRole(ctx, organizationId, 'ADMIN');
    const where = { organizationId };
    const take = Math.min(Math.max(limit ?? 20, 1), 200);
    const [items, total] = await Promise.all([
      ctx.db.actionTicket.findMany({ where, orderBy: { createdAt: 'desc' }, take, skip: Math.max(0, offset ?? 0) }),
      ctx.db.actionTicket.count({ where }),
    ]);
    return { items, total };
  },

  appRun: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
    // #696: ref is an AppRun ID or an hrn:apprun:<root>:<app>:<run-id> URN. A
    // bare cuid/UUIDv7 goes direct; a URN decomposes via resolveAppRunRef.
    let id: string;
    if (isId(ref)) {
      id = ref;
    } else {
      try {
        ({ id } = await resolveAppRunRef(ctx.db, ref));
      } catch (err) {
        if (err instanceof AppRunNotFoundError) return null;
        throw err;
      }
    }
    const run = await ctx.db.appRun.findUnique({ where: { id } });
    if (!run) return null;
    // #1577 — an unreadable run reads as MISSING, never Forbidden: the
    // difference was an existence oracle over run ids. The platform's
    // concealment posture (#1316, #1381; Ada #5919) and what MCP
    // hadron_get_run already does. Only an authorization denial is concealed;
    // any other error still surfaces.
    return (await canReadAppRun(ctx, run)) ? run : null;
  },

  /**
   * The "latest run" query (#696) — resolves the most recent run of an App to a
   * CONCRETE run (whose `.urn` is a concrete apprun URN). "current/latest/
   * previous" are queries, never magic run-ids in URN space (cor:urn:010:02).
   * `previous: true` returns the run before the latest (the second-most-recent).
   */
  latestAppRun: async (
    _: unknown,
    { appRef, previous }: { appRef: string; previous?: boolean | null },
    ctx: Context,
  ) => {
    const appId = await resolveAppRefOrNotFound(ctx, appRef);
    const app = await ctx.db.app.findFirst({ where: { id: appId, deletedAt: null } });
    if (!app) throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
    // #5077 (F3a-2; cor:dmo:050:12): the latest run of an App a person owns is anyone's run, so only whoever manages that
    // App as themself reads it (the owner, an owner-role member). Not a platform admin, an ordinary member, the impersonated
    // owner or another person: each is answered as for a missing App.
    if (app.organizationId === null) {
      if (!(await managesPersonalAppOf(ctx, app.id))) {
        throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
      }
    } else if (!isPlatformAdmin(ctx)) {
      try {
        // Owner-or-org READER — App may be org-owned or user-owned (spec 047).
        await requireOwnerOrOrgRole(ctx, app, 'READER');
      } catch {
        // Denied ≡ not-found (no existence oracle for foreign apps).
        throw new GraphQLError('App not found.', { extensions: { code: 'NOT_FOUND' } });
      }
    }
    const [run] = await ctx.db.appRun.findMany({
      where: { appId },
      orderBy: { createdAt: 'desc' },
      skip: previous ? 1 : 0,
      take: 1,
    });
    return run ?? null;
  },

  /**
   * Usage-vs-limit for a scope (#510): the org's counters, plus one app's
   * when appRef is given. Rows are materialized on first view (seeded with
   * the platform defaults) so the admin surface never shows a blank —
   * ensureQuotaRowsForScope also rolls expired windows.
   */
  quotaCounters: async (
    _: unknown,
    { orgRef, appRef, userRef }: { orgRef?: string | null; appRef?: string | null; userRef?: string | null },
    ctx: Context,
  ) => {
    const { scopes } = await resolveQuotaScopes(ctx, { orgRef, appRef, userRef });
    await Promise.all(scopes.map((s) => ensureQuotaRowsForScope(ctx.db, s.scopeKind, s.scopeId)));
    return ctx.db.quotaCounter.findMany({
      where: { OR: scopes.map((s) => ({ scopeKind: s.scopeKind, scopeId: s.scopeId })) },
      orderBy: [{ scopeKind: 'asc' }, { action: 'asc' }],
    });
  },

  /**
   * The policy debug surface (#510): explain the STANDING chain — org ∧
   * user (optional) ∧ app — for one action, with per-layer verdicts. This
   * answers "would a run of this app (as this user) be allowed to X, and
   * which link says no". Trigger/run links are per-trigger and therefore
   * not part of the standing chain; the run detail shows the snapshot that
   * actually applied.
   */
  effectiveActionPolicy: async (
    _: unknown,
    { appRef, action, userRef }: { appRef: string; action: string; userRef?: string | null },
    ctx: Context,
  ) => {
    const app = await requireScheduleAdmin(ctx, appRef);
    const [org, appRow] = await Promise.all([
      ctx.db.organization.findUniqueOrThrow({
        where: { id: app.organizationId },
        select: { policy: true },
      }),
      ctx.db.app.findUniqueOrThrow({ where: { id: app.id }, select: { policy: true } }),
    ]);
    const layers: Array<{ layer: string; link: ReturnType<typeof parsePolicyLink> }> = [
      { layer: 'org', link: parsePolicyLink(org.policy) },
    ];
    if (userRef && userRef.trim() !== '') {
      const { id: userId } = await resolveUserRef(ctx.db, userRef);
      const user = await ctx.db.user.findUniqueOrThrow({
        where: { id: userId },
        select: { policy: true },
      });
      layers.push({ layer: 'user', link: parsePolicyLink(user.policy) });
    }
    layers.push({ layer: 'app', link: parsePolicyLink(appRow.policy) });
    return explainPolicyChain(action as PolicyAction, layers);
  },
};
