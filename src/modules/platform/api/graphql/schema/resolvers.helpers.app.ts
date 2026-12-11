/**
 * Resolver helpers for Apps: loading an App, who is a member of it and in which role, what a member-only view withholds, and
 * the memories of an App's team space.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and an App is `platform`'s. The App helpers the memory layer's own gates still call stay in that file for now.
 */
import { APP_OWNER_MEMBER_ROLE, type AppAdmission, type AppRow, type Context, type EagerAppAgentRow, isOrgMemberOrAdmin, isPlatformAdmin, liveOrgAppWhere, orgAppMemberRow, readPrimaryAppAgent, resolveRefArg, resolveRequiredRefArg } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { appTenantRowFilter } from '../../../../core/lib/auth/appIdTenant.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { sharedUrnAgentSlug } from '../../../lib/sharedMemoryLegacyKey.js';

export const resolveAppRefArg = (
  db: Context['db'],
  a: { ref?: string | null; id?: string | null },
): Promise<string> =>
  resolveRefArg(db, (d, ref) => resolveAppRef(d, ref), { ...a, label: 'app' });

export const resolveRequiredAppRef = (
  db: Context['db'],
  ref?: string | null,
): Promise<string> =>
  resolveRequiredRefArg(db, (d, r) => resolveAppRef(d, r), { ref, label: 'app' });

/**
 * Fetch an App's stored urn by id, memoized per request (#696). Backs the
 * AppRun.urn field resolver on the run-audit list surfaces (appRuns), where many
 * runs in a page typically share one App — without memoization each row would
 * issue an identical findUnique.
 */
export function loadAppUrn(ctx: Context, appId: string): Promise<string | null> {
  const cache = (ctx.appUrnCache ??= new Map<string, Promise<string | null>>());
  let pending = cache.get(appId);
  if (!pending) {
    pending = ctx.db.app
      .findUnique({ where: { id: appId }, select: { urn: true } })
      .then((a: { urn: string } | null) => a?.urn ?? null);
    cache.set(appId, pending);
  }
  return pending;
}

/**
 * Fetch a full App row by id, memoized per request (#831). Sibling of
 * `loadAppUrn` with the same rationale — a run-audit page shares one App across
 * many rows, so `AppRun.app` must not become one findUnique per row.
 *
 * Returns the raw row INCLUDING soft-deleted (the caller decides): an audit
 * list legitimately shows runs of an App that was deleted afterwards, and the
 * run's `appId` is the durable record either way.
 */
export function loadApp(ctx: Context, appId: string): Promise<AppRow | null> {
  const cache = (ctx.appRowCache ??= new Map<string, Promise<AppRow | null>>());
  let pending = cache.get(appId);
  if (!pending) {
    pending = ctx.db.app.findUnique({ where: { id: appId } }) as Promise<AppRow | null>;
    cache.set(appId, pending);
  }
  return pending;
}

/**
 * #5636 (Holger R1): the same arm for a member of ANY role. The list queries' prefilter; the row filter and
 * {@link isUserOwnedAppMember} decide admission.
 */
export function userOwnedAppMemberWhere(userId: string): Prisma.AppWhereInput {
  return { ownerUserId: { not: null }, members: { some: { userId } } };
}

/**
 * hadron-internal#103 (cor:dmo:050:02 "Built for a user-owned App", cor:dmo:050:12): the same arm for a member holding the
 * OWNER role only. The prefilter of the inverse install lists (`Agent.apps`, `Agent.appAgents`), which answer "this App runs
 * this Agent", the fact a plain member is withheld. A prefilter only: the row check in those resolvers decides.
 */
export function userOwnedAppOwnerMemberWhere(userId: string): Prisma.AppWhereInput {
  return { ownerUserId: { not: null }, members: { some: { userId, role: APP_OWNER_MEMBER_ROLE } } };
}

/**
 * #5761 (R1 for an organization's App; cor:dmo:050:02, :04): the organization's-App twin of {@link userOwnedAppMemberWhere},
 * a member of ANY role. The list queries' prefilter; {@link isOrgAppMember} decides a point read.
 */
export function orgAppMemberWhere(userId: string): Prisma.AppWhereInput {
  return { ...liveOrgAppWhere(), members: { some: { userId } } };
}

/**
 * #5761 (cor:dmo:050:12): the organization's-App twin of {@link userOwnedAppOwnerMemberWhere}, a member holding the OWNER role
 * (who manages the App, in the organization or not). The prefilter of the inverse install lists.
 */
export function orgAppOwnerMemberWhere(userId: string): Prisma.AppWhereInput {
  return { ...liveOrgAppWhere(), members: { some: { userId, role: APP_OWNER_MEMBER_ROLE } } };
}

/** #5761 (cor:dmo:050:12): is the caller an OWNER-role member of this live organization's App (a manager, in the organization or not)? */
export function isOrgAppOwnerMember(ctx: Context, app: { id: string; ownerUserId: string | null; deletedAt?: Date | null }): Promise<boolean> {
  return orgAppMemberRow(ctx, app, APP_OWNER_MEMBER_ROLE);
}

/**
 * #5636: does the caller reach this USER-owned App without owner privilege: a user who is neither its owner nor a CURRENT
 * owner-role member? Admission (`requireAppRead`) only lets a member of the App through, so for a reader of the App this IS
 * the plain member; a caller admitted any other way (an App's own pure key, no user id) is not decided here and keeps its
 * own gates. Such a caller gets the member projection: identity, properties and their own answers; every other field answers
 * `null` = withheld. Decided from the App row and a current-membership point query, never from a prefetched relation. A
 * deleted App fails closed (withheld). Platform ADMIN cannot reach a user-owned App at all, and a manager of one is its owner
 * or an owner-role member (excluded here), so no caller who may choose or manage is narrowed by this.
 */
export async function appViewIsMemberOnly(
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  if (!ctx.userId || ctx.impersonation) return false;
  if (app.ownerUserId === null) return orgAppViewIsMemberOnly(ctx, app);
  if (ctx.userId === app.ownerUserId) return false;
  if (app.deletedAt) return true;
  return !(await isUserOwnedAppOwnerMember(ctx, app));
}

/**
 * #5761 (R1, R2, QAX A, QAY A): the organization's-App half of {@link appViewIsMemberOnly}. A real, non-impersonated user
 * who reads an organization's App without reading its organization (not a platform ADMIN, not a live member of the owning
 * organization) and without managing it as an owner-role member gets the member projection. Everyone who read the App before
 * #5761 reached it through the organization (or the platform role) and is not narrowed; an outside owner-role member keeps
 * the manager's view (cor:dmo:050:12). The organization's role is read with {@link isOrgMemberOrAdmin}, the read gate's own
 * predicate. A deleted App fails closed (withheld). The caller passes the App row's `organizationId` (required, so no
 * fresh read is ever hidden here); an App with neither owner, which `chk_app_owner_xor` makes impossible, fails closed too.
 */
async function orgAppViewIsMemberOnly(
  ctx: Context,
  app: { id: string; organizationId: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  if (isPlatformAdmin(ctx)) return false; // a short-circuit only: isOrgMemberOrAdmin below admits a platform admin too
  if (app.organizationId === null) return true; // no owner at all (unreachable under chk_app_owner_xor): withheld
  if (await isOrgMemberOrAdmin(ctx, app.organizationId)) return false;
  if (app.deletedAt) return true;
  return !(await isOrgAppOwnerMember(ctx, { id: app.id, ownerUserId: null, deletedAt: app.deletedAt }));
}

/**
 * Is the caller a real, non-impersonated user holding a current owner-role
 * AppMember row on this live USER-owned App? (#2089.) A point query on the
 * deciding read, never a cached or token-carried role: a demotion or removal
 * committed before this statement refuses; a read whose deciding statement ran
 * earlier may complete as an already authorized read. (#5636: the per-field
 * member-only verdict built on this is memoized per request context in
 * `appMemberOnlyView`, so within one request it is decided once.) Grants READ reach
 * of the App record only, no write or credential authority and no child fields (see
 * {@link appChildrenWithheld}).
 */
export async function isUserOwnedAppOwnerMember(
  ctx: Context,
  app: { id: string; ownerUserId: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  // Cheap short-circuits only; neither of them decides admission. The row the
  // caller holds may have been loaded before a deleteApp committed.
  if (app.ownerUserId === null || app.deletedAt) return false;
  if (ctx.impersonation || !ctx.userId) return false;
  // ONE statement decides live-App AND current-membership together (the join
  // reads the App row and the AppMember row in the same snapshot), so an App
  // deleted after it was loaded is refused here rather than trusted from the
  // caller's earlier read.
  const member = await ctx.db.appMember.findFirst({
    where: {
      appId: app.id,
      userId: ctx.userId,
      role: APP_OWNER_MEMBER_ROLE,
      app: { deletedAt: null, ownerUserId: { not: null } },
    },
    select: { appId: true },
  });
  return member !== null;
}

/** An admission and the request context whose read wrote it: a record is honoured only for that same context. */
interface AppAdmissionRecord extends AppAdmission { ctx: object }

const appAdmissions = new WeakMap<object, AppAdmissionRecord>();

/**
 * #5965: record on `app` (an object one read returned) how that read admitted it. Only an organization's App is recorded;
 * a user-owned App keeps today's decision. The record names the context so a field resolver of another operation or caller
 * can never read it; one read's objects are fresh per resolution (a `findUnique` row, a `findMany` row, a shallow copy).
 */
export function recordAppAdmission<T extends object>(ctx: Context, app: T, admission: AppAdmission): T {
  appAdmissions.set(app, { ...admission, ctx });
  return app;
}

/** #5965: the admission one read recorded on this very object for this very context, or `undefined` (then today's path decides). */
export function appAdmissionOf(ctx: Context, app: object | null | undefined): AppAdmission | undefined {
  const record = app ? appAdmissions.get(app) : undefined;
  return record && record.ctx === ctx ? { via: record.via, ownerRoleMember: record.ownerRoleMember } : undefined;
}

/**
 * #5965: {@link appViewIsMemberOnly}'s organization-App answer, decided from the admission with NO statement. The same four
 * outcomes as {@link orgAppViewIsMemberOnly}: a platform or organization admission is never member-only; a member admission
 * is member-only unless the admitting row holds the owner role. The credential short-circuit comes first, as there.
 */
export function memberOnlyFromAdmission(ctx: Context, admission: AppAdmission): boolean {
  if (!ctx.userId || ctx.impersonation) return false;
  if (admission.via === 'member') return !admission.ownerRoleMember;
  return false;
}

/**
 * Is the App's roster / install / AI-config projection WITHHELD from this
 * caller? (#2089.) Reaching a user-owned App's parent record is not a grant of
 * these children: only the owning user (non-impersonated) and the App's own
 * pure App key keep them, as before. Anyone else who reaches the record gets
 * `null` = "withheld", never `[]`, `0` or `false`. Org-owned Apps are
 * unchanged. Every affected field calls this BEFORE using a prefetched
 * relation or the fallback load.
 */
export function appChildrenWithheld(
  ctx: Context,
  app: { id: string; ownerUserId: string | null },
): boolean {
  if (app.ownerUserId === null) return false;
  if (!ctx.impersonation && ctx.userId && ctx.userId === app.ownerUserId) return false;
  if (!ctx.userId && ctx.appId === app.id) return false;
  return true;
}

/**
 * Column narrowing for the App's TEAM SPACE — the app-class memory hosting
 * `chats:team` and the worklog. NOT sufficient on its own: see
 * {@link resolveAppTeamSpaceMemoryIds}, which is the surface callers want.
 *
 * `class='app'` is a tenancy bucket shared by several row shapes, not one
 * ([[findings:app-class-is-four-row-shapes]], #1003), so a bare
 * `appId + class:'app'` predicate is always wrong:
 *
 * - `workerOf: { none: {} }` excludes a Worker's casting-scoped working memory
 *   (#974), whose App-wide readability is an open policy question owned by
 *   `maySeeWorkerInternals` and must not be settled by accident.
 * - `userMemoryOfAgentId: null` excludes SESSION memories, reachable only
 *   through a session binding. Admitting them on a read gate hands every App
 *   member every anonymous end-user session — the #934/#967 isolation breach.
 *
 * What these columns CANNOT do is separate a LEGACY (pre-#723) team space from
 * a name-addressable `createMemoryInApp` memory: both have every key null. That
 * is the URN matcher's job, and the reason this is not exported alone.
 */
function appTeamSpaceColumnFilter(app: { id: string; organizationId: string | null }) {
  return {
    // hadron-internal#95: the App's id AND its tenant, through the one shared comparison. A row that names the App but sits
    // under another organization is not the App's team space, so no consumer of this filter serves it as the App's.
    ...appTenantRowFilter(app),
    class: 'app' as const,
    deletedAt: null,
    workerOf: { none: {} },
    userMemoryOfAgentId: null,
  };
}

/**
 * The App's tenant (id and organization) for the team-space filters, read from the App row itself, never from a caller.
 * An unknown App answers null and the callers answer nothing (hadron-internal#95).
 */
async function appTenantOf(db: Context['db'], appId: string): Promise<{ id: string; organizationId: string | null } | null> {
  return db.app.findUnique({ where: { id: appId }, select: { id: true, organizationId: true } });
}

/**
 * The memory ids that ARE this App's team space — the identity question.
 *
 * Two kinds qualify, and both must, which is why this is a resolver rather than
 * a `where` object:
 *
 * 1. **Adopted** rows, carrying the #723 key `sharedMemoryOfAgentId`.
 * 2. **Legacy** (pre-#723) rows, whose key is null because identity then lived
 *    in the urn string `<app-urn>:<agent-slug>:shared`.
 *
 * Legacy rows are column-INDISTINGUISHABLE from name-addressable
 * `createMemoryInApp(memoryClass: 'app')` memories, which also carry every key
 * null. Getting this wrong fails in both directions and neither is loud:
 *
 * - Requiring the key drops legacy spaces — `App.sharedMemory` reports none and
 *   the worklog locator finds an empty ledger for an App the adoption sweep has
 *   not reached (PR #1066 review, Copilot: a regression, since both admitted
 *   legacy before).
 * - Dropping the key admits named memories, so an older one wins an
 *   oldest-first pick and is presented as the team space (same PR, Codex).
 *
 * So legacy rows are matched by URN through {@link memoryCarriesLegacyKeyFor} —
 * by PARSED-ATOM EQUALITY, never a SQL pattern. A slug may legally contain `_`,
 * a single-character `LIKE` wildcard, and Prisma's `endsWith`/`contains`
 * compile to `LIKE`, so a pattern would let `sales_bot` adopt `salesXbot`'s
 * space. That module is the one definition the three adoption paths share; this
 * is the fourth reader and deliberately not a fifth copy.
 *
 * Candidates are narrowed by indexed columns first and compared in memory — an
 * App holds a handful of app-class rows, so the scan is trivial.
 *
 * NOTE this is TENANCY, not authorization: it answers "which memory is the team
 * space", never "may the caller read it". Pair with {@link isAppParticipant}.
 * The MCP access map deliberately does NOT use this — see the comment at
 * `getAppTeamSpaceAccess`, which answers the broader ACCESS question.
 */
export async function resolveAppTeamSpaceMemoryIds(
  db: Context['db'],
  appId: string,
): Promise<string[]> {
  const app = await appTenantOf(db, appId);
  if (!app) return [];
  const rows = await db.memory.findMany({
    where: appTeamSpaceColumnFilter(app),
    select: { id: true, urn: true, legacyUrn: true, sharedMemoryOfAgentId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (rows.length === 0) return [];

  const adopted = rows.filter((r) => r.sharedMemoryOfAgentId !== null);
  const unkeyed = rows.filter((r) => r.sharedMemoryOfAgentId === null);
  if (unkeyed.length === 0) return adopted.map((r) => r.id);

  // A LEGACY row is recognised from its OWN urn, not from the install roster.
  //
  // Deriving the slug set from currently-installed agents looked tighter and
  // silently lost history (PR #1066 review, Codex): uninstall HARD-DELETES the
  // AppAgent row while deliberately RETAINING the pairing's memories (FR-005),
  // so a legacy space whose agent was later uninstalled would stop being
  // recognised — App.sharedMemory null, teamWorkItems an empty ledger — while
  // the adopted branch, keyed on a column, kept working. A predicate that
  // forgets more than its sibling as installs change is the wrong shape.
  //
  // The roster cross-check bought nothing here anyway. `chat-scope` matches
  // slugs because it resolves ONE (app, agent) pairing; this asks the broader
  // "is this row a team space of THIS App", and `appId` has already answered
  // the tenancy half. What remains is the urn's own shape, and
  // `sharedUrnAgentSlug` already rejects the one collision that matters — a
  // name-addressable `…:<agent>:app-mem:<name>` row, including one literally
  // named "shared".
  const legacy = unkeyed.filter(
    (r) => sharedUrnAgentSlug(r.urn) !== null || sharedUrnAgentSlug(r.legacyUrn) !== null,
  );

  // Preserve the createdAt ordering the caller's oldest-first picks rely on.
  const keep = new Set([...adopted, ...legacy].map((r) => r.id));
  return rows.filter((r) => keep.has(r.id)).map((r) => r.id);
}

/**
 * #2861 (cor:dmo:050:17) — the App's FREE-STANDING app memories: the
 * `createAppMemory` rows (cor:acl:010:01), app-class and App-scoped but neither
 * the team space nor linked by any live Agent item. Identity only, like
 * {@link resolveAppTeamSpaceMemoryIds}: pair with {@link isAppParticipant}.
 *
 * Built on the same column filter, so a Worker's working memory and a session
 * memory stay out, and `teamSpaceIds` (passed in, already resolved by the
 * caller) is subtracted so a legacy unkeyed team space is not a second kind.
 * A memory an Agent links is that Agent's source, not this one.
 */
export async function resolveAppFreeStandingMemoryIds(
  db: Context['db'],
  appId: string,
  teamSpaceIds: readonly string[],
): Promise<string[]> {
  const app = await appTenantOf(db, appId);
  if (!app) return [];
  const rows = await db.memory.findMany({
    where: {
      ...appTeamSpaceColumnFilter(app),
      sharedMemoryOfAgentId: null,
      isInstallMemory: false,
      installOfAgentId: null,
      agentItems: { none: { deletedAt: null } },
      ...(teamSpaceIds.length > 0 ? { id: { notIn: [...teamSpaceIds] } } : {}),
    },
    select: { id: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map((r) => r.id);
}

/**
 * #3976 (cor:dmo:050:21): an uninstalled App is kept read-only. Refuses with the
 * `APP_UNINSTALLED` code the other App doors use; call it AFTER the access gate.
 */
export function assertAppNotUninstalled(app: { id: string; uninstalledAt: Date | null }): void {
  if (app.uninstalledAt) {
    throw new GraphQLError('Cannot update an uninstalled App.', {
      extensions: { code: 'APP_UNINSTALLED', appId: app.id },
    });
  }
}

export function readPrimaryAgentRecordFromEager(
  parent: { appAgents?: unknown },
): unknown | undefined {
  if (parent.appAgents === undefined) return undefined;
  const first = readPrimaryAppAgent(parent);
  return first?.agent ?? null;
}

export function readAllAgentRecordsFromEager(
  parent: { appAgents?: unknown },
): unknown[] | undefined {
  const rows = parent.appAgents;
  if (!Array.isArray(rows)) return undefined;
  return rows.map((r) => (r as EagerAppAgentRow).agent);
}

/**
 * "Is the caller a non-`reader` member of this App?" — the AppMember half of
 * the worker-staffing gate (castWorker, formerly createTeamPersona's mint
 * gate), extracted here (#952) so the one
 * conventional read-only role spelling lives in a single place rather than
 * being restated by each surface that admits App members.
 *
 * `installAgentIntoAppCore` deliberately does NOT use it — see the note on its
 * gate: installing an EXISTING Agent is itself a read grant on that Agent's
 * design, which minting a fresh one is not.
 *
 * AppMember roles are free-form strings drawn from the Agent's
 * `installationPolicy.memberRoles`, so `reader` is the one conventional
 * read-only spelling this predicate knows (case-insensitive, trimmed).
 *
 * Never admits on a USER-owned App: spec 047 keeps those strictly owner-only,
 * and the owner is already admitted by the org/owner gate this backs up.
 * Never admits under impersonation — support sessions are read-only (#875).
 */
export async function isNonReaderAppMember(
  ctx: Context,
  app: { id: string; ownerUserId: string | null },
): Promise<boolean> {
  if (ctx.impersonation || !ctx.userId || app.ownerUserId !== null) return false;
  const member = await ctx.db.appMember.findUnique({
    where: { appId_userId: { appId: app.id, userId: ctx.userId } },
    select: { role: true },
  });
  return !!member && member.role.trim().toLowerCase() !== 'reader';
}
