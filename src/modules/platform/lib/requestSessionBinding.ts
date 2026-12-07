/**
 * Binding a request to a worker session: the `X-Hadron-Session` header, the session a sessionless `/mcp` request
 * names, and the one ownership check behind every binding (#934, #5857, #3818).
 *
 * Moved here from `auth/middleware/auth.ts` by #6153 (slice B of the `auth` pilot), no statement changed. A session
 * is `platform`'s (its table, its ownership rule, its supersession refusal), and `auth`, which may import nothing
 * above it, resolved the credential and then reached up for all of this. `auth` keeps the credential step
 * (`resolveCredentialContextWithStatus`); every transport already calls that and then the binding here, in turn.
 * `resolveAuthContext` and `resolveAuthContextWithStatus` are the two steps as one call.
 */
import type { GraphQLError } from 'graphql';
import type { Request } from 'express';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { publishActor, publishUser } from '../../../shared/lib/requestActor.js';
import {
  resolveCredentialContextWithStatus, type AuthContext, type CredentialStatus,
} from '../../auth/middleware/auth.js';
import { refuseSupersededSession, supersededRefusalOf } from './sessionSuperseded.js';
import { loadSessionBinding, type SessionBinding } from './sessionBinding.js';
import { ownsSession } from './sessionOwnership.js';
import { normalizeSessionHandle } from './sessionHandle.js';

/** The credential step, then the session binding: the context a request runs with. Bearer token only (see `auth`). */
export async function resolveAuthContext(req: Request, db: PrismaClient): Promise<AuthContext> {
  return (await resolveAuthContextWithStatus(req, db)).auth;
}

/** `resolveAuthContext` plus the credential's status; only the /graphql context builder needs the second half. */
export async function resolveAuthContextWithStatus(
  req: Request,
  db: PrismaClient,
): Promise<{ auth: AuthContext; credentialStatus: CredentialStatus }> {
  const result = await resolveCredentialContextWithStatus(req, db);
  await bindPresentedSession(req, db, result.auth);
  return result;
}

/** Apply the execution header only after a transport has accepted the credential. */
export async function bindPresentedSession(req: Request, db: PrismaClient, ctx: AuthContext): Promise<void> {
  const header = req.headers['x-hadron-session'];
  const sessionId = Array.isArray(header) ? header[0] : header;
  if (sessionId) await bindSession(db, ctx, sessionId);
  // #2176: the validated user behind this request's writes, from the SAME resolved context
  // `editorFromAuth` reads for the revision, never from anything the client asserts.
  publishUser(ctx.userId ?? null);
}

/**
 * #5857 (H1): bind the session a sessionless `/mcp` request NAMES, by id or by handle, to the resolved principal.
 * ONE check behind both spellings: the name is tried as an id through `validateSessionBinding` (a pure App key's own
 * App's session, or a user's own), and, for a caller with a user, as that user's handle among their OPEN sessions.
 * A pure App key has no user, so a handle never resolves for it. An unknown name, another caller's session, another
 * App's session and an ended, dormant or expired one all end the same way (null, `sessionBindingRefused`), so the
 * refusal says nothing about which it was (cor:api:140:02). Never creates a row. Publishes the validated user like
 * `bindPresentedSession`. Returns the bound session's id, or null.
 */
async function validateNamedSession(db: PrismaClient, ctx: AuthContext, id: string): Promise<SessionBinding | null> {
  const { binding, ended } = await loadSessionBinding(db, ctx, id);
  // The typed superseded refusal is judged only for a session the caller owns, on the same read as its lifecycle state:
  // a foreign ended session answers exactly like an unknown name (cor:api:140:02), never a 409 that discloses its state.
  if (ended) await refuseSupersededSession({ ...ctx, db }, id, (row) => ownsSession(ctx, row));
  return binding;
}

/**
 * What resolving a session name found. `binding` is the session the name binds (null = not one of the caller's open
 * sessions). `supersededRefusal` is the typed #3818 refusal the name owes when it is the id of one of the caller's OWN
 * superseded sessions, or a handle that matched one of the caller's open sessions which then ended before its binding
 * load: in both paths the session is the caller's own (checked with `ownsSession`), the refusal is already BUILT, and
 * the caller raises it when it chooses, so no later read can change the answer. `refusalFault` holds a failure of
 * BUILDING that refusal (a database or successor-read error); it is surfaced only if this outcome is the one chosen,
 * so it can never pre-empt a conflict that a later name would establish.
 */
export type NamedSessionOutcome = {
  binding: SessionBinding | null;
  supersededRefusal: GraphQLError | null;
  refusalFault?: { error: unknown };
};

/** Raise what an outcome owes: its typed refusal, or the failure of building it. */
export function raiseNamedSessionOutcome(outcome: NamedSessionOutcome): void {
  if (outcome.supersededRefusal) throw outcome.supersededRefusal;
  if (outcome.refusalFault) throw outcome.refusalFault.error;
}

/**
 * The ONE resolver of a session name, shared by binding and by the request's conflict check so the two can never
 * resolve a name differently. It NEVER raises a refusal: it hands it back in the outcome, so the conflict check can
 * compare names BEFORE any refusal (or failure to build one) can mask a conflict, and raise it afterwards without
 * looking anything up again. The name is tried as an id first; then, for a caller with a user, as that user's handle
 * among their OPEN sessions.
 *
 * An id of one of the caller's OWN sessions that cannot bind (ended, expired, dormant) is REFUSED, never retried as a
 * handle: a handle equal to that id would otherwise hand the call to another of the caller's sessions. A session that is
 * not the caller's (or no session at all) leaves the name free to be read as a handle, so it discloses nothing.
 */
export async function resolveNamedSessionOutcome(db: PrismaClient, ctx: AuthContext, name: string): Promise<NamedSessionOutcome> {
  const refusalOf = async (id: string): Promise<Pick<NamedSessionOutcome, 'supersededRefusal' | 'refusalFault'>> => {
    try {
      // ownership is judged on the same read as the lifecycle state (see supersededRefusalOf)
      return { supersededRefusal: await supersededRefusalOf({ ...ctx, db }, id, (row) => ownsSession(ctx, row)) };
    } catch (error) {
      return { supersededRefusal: null, refusalFault: { error } };
    }
  };
  const { binding, ended } = await loadSessionBinding(db, ctx, name);
  if (binding) return { binding, supersededRefusal: null };
  if (!ended && !ctx.userId) return { binding: null, supersededRefusal: null };
  const own = await db.session.findUnique({ where: { id: name }, select: { appId: true, userId: true, launchOperationId: true } });
  if (own && ownsSession(ctx, own)) return { binding: null, ...(ended ? await refusalOf(name) : { supersededRefusal: null }) };
  if (!ctx.userId) return { binding: null, supersededRefusal: null };
  const row = await db.session.findFirst({
    where: { userId: ctx.userId, handle: normalizeSessionHandle(name), endedAt: null, deletedAt: null },
    select: { id: true },
  });
  if (!row) return { binding: null, supersededRefusal: null };
  const byHandle = await loadSessionBinding(db, ctx, row.id);
  // The refusal is built only if the matched session is STILL the caller's on the read that classifies it as superseded.
  return { binding: byHandle.binding, ...(byHandle.ended ? await refusalOf(row.id) : { supersededRefusal: null }) };
}

/**
 * Bind the session a sessionless `/mcp` request names. The request's conflict check ({@link resolveNamedSessionOutcome}) has
 * already resolved the name, and `resolution` carries what it found, so the bind never resolves a name itself:
 * `'id'` takes it as a session id the check resolved, so a session that has ended since is refused, never retried as a handle;
 * `'none'` means the check resolved the name to NO session, so nothing is looked up again (a session created since cannot be
 * adopted): the request is refused. There is no third mode: a value outside these two throws (#6023), so a caller that skipped
 * the check cannot get a second, divergent resolution by default.
 */
export async function bindNamedSession(
  db: PrismaClient, ctx: AuthContext, name: string,
  { resolution }: { resolution: 'id' | 'none' },
): Promise<string | null> {
  if (resolution !== 'id' && resolution !== 'none') throw new Error('bindNamedSession: resolution must be "id" or "none"');
  const binding = resolution === 'none' ? null : await validateNamedSession(db, ctx, name);
  publishUser(ctx.userId ?? null);
  if (!binding) {
    ctx.sessionBindingRefused = true;
    return null;
  }
  ctx.sessionId = binding.sessionId;
  publishActor(binding.actor);
  return binding.sessionId;
}

/**
 * Bind the `X-Hadron-Session` header to the resolved principal (#934, amending
 * `cor:aut:020:02`) — ONE binding path for both principal shapes, so the honor
 * conditions (active: not ended, not past a hard expiry) can never drift:
 *
 *   - **App-key** (pure — no userId by construction): the session must belong
 *     to the App. The original cor:aut:020:02 rule, unchanged.
 *   - **User credential** (hdr_user_ key or JWT): the session must be
 *     ATTRIBUTED TO this user — strict `session.userId === ctx.userId`, no
 *     platform-admin bypass, and never under impersonation (a support session
 *     heartbeating the target's coding session would be attribution theater).
 *     Ownership replaces App-membership as the predicate because the sessions
 *     this exists for — user-credential MCP coding sessions — are
 *     self-attributed with `appId: null`.
 *
 * Binding stays ATTRIBUTION, never a credential: it feeds the usage-event
 * heartbeat the #930 reaper counts (#933 fixed the writers; this fixes the
 * missing binding for user principals, whose continuously-busy MCP sessions
 * otherwise read as idle and get reaped — freeing their Worker mid-work,
 * cor:agt:020:03). It must never widen what the caller may do: the
 * session-scope branch in `getAccessibleMemoryIds` (and its MCP twin) is
 * gated on the PURE App-key shape, so a user principal's binding leaves their
 * memory reach exactly their user reach (the #967 narrow-never-grant posture,
 * mirrored for user principals).
 *
 * A superseded execution binding is refused typed (#3818 V24). Other invalid
 * bindings retain the existing silent-drop behavior for both principal shapes.
 */
async function bindSession(
  db: PrismaClient,
  ctx: AuthContext,
  sessionId: string,
): Promise<void> {
  const bound = await validateSessionBinding(db, ctx, sessionId);
  if (!bound) {
    ctx.sessionBindingRefused = true;
    return;
  }
  ctx.sessionId = bound.sessionId;
  // #1610: the Worker / Agent behind this request's writes comes from the
  // binding just validated — the one thing a client cannot assert.
  publishActor(bound.actor);
}

/**
 * The ONE ownership check behind every session binding (#934): the header
 * above, and the MCP connection binding `hadron_start_session` sets (DAC,
 * #1610 follow-on), which re-validates it on every request. An active session
 * (not ended, not past a hard expiry, not DORMANT) of the caller's own: an App
 * key's own App's session, or a user's own session, never under
 * impersonation. Returns null for anything else.
 */
export async function validateSessionBinding(
  db: PrismaClient,
  principal: AuthContext,
  sessionId: string,
): Promise<SessionBinding | null> {
  // #3401: the check itself lives in a leaf module the shared App-key session predicate can import; this wrapper
  // adds only the #3818 V24 typed refusal of a superseded execution binding, judged (as before) only for an ended row.
  const { binding, ended } = await loadSessionBinding(db, principal, sessionId);
  if (ended) await refuseSupersededSession({ ...principal, db }, sessionId);
  return binding;
}
