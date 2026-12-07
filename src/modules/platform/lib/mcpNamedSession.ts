/**
 * #5857 (H1 and H2 of plans:mcp-scale) — a session NAMED on a sessionless `/mcp` request.
 *
 * Sessionless serving keeps nothing about a connection, so which App, memory, organization and scope a call runs in
 * comes from the request. A chat that names its session (the `session` argument of a tool call, or the
 * `X-Hadron-Session` header) gets all four from that session's durable record instead of from the client's one stored
 * selection, which every chat on that client shares (cor:acl:020:01: a call that names a session outranks the stored
 * selection; an App key outranks all).
 *
 * Storage is not authorization. The record is a cache of a choice, so every pointer is re-authorized as the caller is
 * NOW, with the gates the rest of the surface uses (`isAppParticipant`, `getMemberOrgIds`, `canReadScope`,
 * `canReadMemory`), exactly as `loadMcpSessionState` does for a client's stored selection:
 *   - an App or organization the caller cannot reach REFUSES the session (it is never adopted, and the answer is the
 *     one an unknown name gets);
 *   - a memory or scope the caller can no longer read is not adopted (the caller has no selection), so a read of it
 *     goes through the ordinary read gate, never around it.
 * A named session never WIDENS a principal (cor:acl:010:04): a pure App key keeps its own App, and what the session
 * narrows it to is applied by `canReadMemory` / `canReadScope` off `auth.sessionId`, which the caller binds first.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { raiseNamedSessionOutcome, resolveNamedSessionOutcome, type NamedSessionOutcome } from './requestSessionBinding.js';
import type { Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { isAppParticipant } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../core/mcp/access-control.js';
import { getMemberOrgIds } from '../../auth/lib/auth/memberOrgIds.js';
import { canReadScope } from '../../core/lib/scopes.js';
import type { RestoredMcpSelection } from './mcpSessionState.js';

/** The header that names a session on a request (any spelling `bindPresentedSession` acts on). */
export const SESSION_HEADER = 'x-hadron-session';

/** Every tools/call message of a request body (one, or a batch). */
function toolCalls(body: unknown): Array<{ params: { name?: unknown; arguments?: Record<string, unknown> } }> {
  const items = Array.isArray(body) ? body : [body];
  return items.filter(
    (m): m is { params: { name?: unknown; arguments?: Record<string, unknown> } } =>
      typeof m === 'object' && m !== null && (m as { method?: unknown }).method === 'tools/call'
      && typeof (m as { params?: unknown }).params === 'object' && (m as { params?: unknown }).params !== null,
  );
}

function trimmedName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t.length > 0 ? t : null;
}

/** `hadron_end_session` names its session in `id` (the same table the tool gate reads: `SESSION_ARGUMENT`). */
const END_SESSION_TOOL = 'hadron_end_session';

/**
 * What a request SAYS about its session, before any name is resolved: the header, the `session` argument of each tool
 * call, how many tool calls name none, and the `id` of each `hadron_end_session` (a target, judged only for agreement).
 */
export function sessionNamesOfRequest(headerValue: string | string[] | undefined, body: unknown) {
  const header = trimmedName(Array.isArray(headerValue) ? headerValue[0] : headerValue);
  const args = new Set<string>();
  const endIds = new Set<string>();
  let unnamedCalls = 0;
  for (const call of toolCalls(body)) {
    const arg = trimmedName(call.params.arguments?.session);
    if (arg) args.add(arg);
    else unnamedCalls += 1;
    if (call.params.name === END_SESSION_TOOL) {
      const id = trimmedName(call.params.arguments?.id);
      if (id) endIds.add(id);
    }
  }
  return { header, args: [...args], unnamedCalls, endIds: [...endIds] };
}

/**
 * The one session a request names: the header, or the `session` argument of its tool calls.
 * `conflict` is true when the request names two different ones, because one request carries ONE resolved selection and
 * honouring either would be a guess. A conflict is refused before anything is read or written (cor:aut:020:02,
 * cor:acl:020:01). Judged on the CANONICAL session, so an id and its own handle (or two spellings of one handle) agree:
 *   - the header and an argument, or two calls of one batch, that name different sessions;
 *   - a batch where some tool calls name a session and others name none, with no header over them all (the unnamed ones
 *     would run in the named one's selection instead of the stored one they ask for);
 *   - a `hadron_end_session` whose `id` is not the session the request names.
 * A name that does not resolve stands for itself, so two different unresolvable names still conflict.
 */
export async function namedSessionOfRequest(
  db: PrismaClient,
  auth: AuthContext,
  headerValue: string | string[] | undefined,
  body: unknown,
): Promise<{ name: string | null; resolvedId: boolean; conflict: boolean }> {
  const { header, args, unnamedCalls, endIds } = sessionNamesOfRequest(headerValue, body);
  const names = [...new Set([...(header ? [header] : []), ...args])];
  if (names.length === 0) return { name: null, resolvedId: false, conflict: false };
  if (!header && args.length > 0 && unnamedCalls > 0) return { name: null, resolvedId: false, conflict: true };
  // The SAME resolver binding uses (id first, then handle), so the conflict check and the bind agree on every name.
  // Each name is resolved ONCE here and never again: `binding` null means it resolved to no session of the caller's, so
  // it stands for itself, and `supersededRefusal` carries the one refusal this name owes, already built, to be raised after the comparison.
  // One resolution per RAW name, even when a selector and a `hadron_end_session` id repeat it.
  const seen = new Map<string, NamedSessionOutcome>();
  const resolveOnce = async (raw: string): Promise<NamedSessionOutcome> => {
    const known = seen.get(raw);
    if (known) return known;
    const outcome = await resolveNamedSessionOutcome(db, auth, raw);
    seen.set(raw, outcome);
    return outcome;
  };
  const first = await resolveOnce(names[0]);
  const firstId = first.binding?.sessionId ?? null;
  const firstKey = firstId ?? names[0];
  for (const other of [...names.slice(1), ...endIds]) {
    if (((await resolveOnce(other)).binding?.sessionId ?? other) !== firstKey) {
      return { name: null, resolvedId: false, conflict: true };
    }
  }
  // No conflict: now the typed refusal the chosen name owes (it never masks a conflict above), raised from the outcome
  // captured by the one resolution, not from a second lookup of the name.
  raiseNamedSessionOutcome(first);
  // Hand the dispatcher the session id this check resolved, so a name is resolved ONCE per request, and tell it so
  // (`resolvedId`): the bind then takes that id ONLY (a session that ended since is refused, never retried as a handle),
  // and a name that resolved to NO session is refused without being looked up again.
  return { name: firstKey, resolvedId: firstId !== null, conflict: false };
}

/**
 * How the dispatcher binds what {@link namedSessionOfRequest} resolved: a name the check resolved to a session is bound
 * by that id ONLY ('id'), and a name it resolved to nothing is refused without a second lookup ('none'), so neither a
 * session that ended since nor one created since can be adopted. One mapping, used by the dispatcher and pinned directly.
 */
export function bindResolutionOf(named: { resolvedId: boolean }): 'id' | 'none' {
  return named.resolvedId ? 'id' : 'none';
}

/**
 * Put the RESOLVED session id where a tool call named one by handle, so the tools that validate `session` themselves
 * (they accept ids) see what the request layer resolved. Mutates the parsed body in place.
 */
export function rewriteNamedSessionArguments(body: unknown, sessionId: string): void {
  for (const call of toolCalls(body)) {
    if (trimmedName(call.params.arguments?.session) && call.params.arguments) call.params.arguments.session = sessionId;
  }
}

/**
 * What a bound session selects, re-authorized for `auth` as they are now. Null = the session is REFUSED (its App or
 * organization is out of the caller's reach). `auth.sessionId` must already be the bound session: it is what narrows a
 * pure App key's memory and scope reach.
 */
export async function deriveSessionSelection(
  db: PrismaClient,
  auth: AuthContext,
  sessionId: string,
): Promise<RestoredMcpSelection | null> {
  const row = await db.session.findUnique({
    where: { id: sessionId },
    select: { appId: true, memoryId: true, selectedOrganizationId: true, selectedScopeId: true, deletedAt: true, endedAt: true },
  });
  // The shared binding check does not look at a soft delete; a deleted session is not one of the caller's open sessions.
  if (!row || row.deletedAt || row.endedAt) return null;
  const restored: RestoredMcpSelection = {};
  const ctx = {
    db,
    clientId: auth.clientId ?? undefined,
    userId: auth.userId,
    appId: auth.appId,
    sessionId: auth.sessionId,
    roles: auth.roles as Context['roles'],
    organizationId: auth.organizationId ?? undefined,
  } as Context;

  // ── App ─────────────────────────────────────────────────────────────────────
  // A pure App key keeps its own App (the binding already proved the session is that App's); a person's session
  // brings its App along, if they still participate in it.
  if (auth.userId && row.appId) {
    const app = await db.app.findFirst({
      where: { id: row.appId, deletedAt: null, uninstalledAt: null },
      select: { id: true, organizationId: true, ownerUserId: true },
    });
    if (!app || !(await isAppParticipant(ctx, app))) return null;
    restored.appId = app.id;
    restored.organizationId = app.organizationId;
  }
  const effectiveAppId = restored.appId ?? auth.appId;
  const effectiveOrganizationId = restored.appId ? restored.organizationId : auth.organizationId;

  // ── Organization ────────────────────────────────────────────────────────────
  if (row.selectedOrganizationId) {
    if (auth.userId) {
      const org = await db.organization.findFirst({ where: { id: row.selectedOrganizationId, deletedAt: null }, select: { id: true } });
      const memberOrgIds = await getMemberOrgIds(db, auth.userId, auth.impersonation?.orgId);
      if (!org || !memberOrgIds.includes(org.id)) return null;
      restored.activeOrgId = org.id;
    } else if (row.selectedOrganizationId !== (effectiveOrganizationId ?? null)) {
      // A pure key carries its organization in the credential: a session naming another is out of its reach.
      return null;
    }
  }

  // ── Scope: lifecycle, then the scope READ gate (never adopted when unreadable) ──
  // Judged with the SAME effective App as the memory below (a person's session brings its own).
  ctx.appId = effectiveAppId;
  if (row.selectedScopeId) {
    const scope = await db.scope.findFirst({ where: { id: row.selectedScopeId, deletedAt: null } });
    if (scope && (await canReadScope(ctx, scope))) restored.activeScopeId = scope.id;
  }

  // ── Memory: the ordinary read gate, as the caller is NOW and with the session's App ──
  if (row.memoryId) {
    const memory = await db.memory.findFirst({ where: { id: row.memoryId, deletedAt: null }, select: { id: true, urn: true } });
    if (memory) {
      const authForRead: AuthContext = effectiveAppId
        ? { ...auth, appId: effectiveAppId, organizationId: effectiveOrganizationId ?? undefined }
        : auth;
      if (await canReadMemory(db, authForRead, memory.id)) restored.memoryUrn = memory.urn;
    }
  }
  return restored;
}

/** What `hadron_set_active_*` writes onto a named session (the sessionless counterpart of the stored client selection). */
export interface SessionSelectionPatch {
  appId?: string | null;
  memoryId?: string | null;
  selectedOrganizationId?: string | null;
  selectedScopeId?: string | null;
}

/** How a write onto a named session ended: `stored`, `gone` (no live row: it ended or was deleted since the request began), `failed` (the database refused). */
export type SessionSelectionOutcome = 'stored' | 'gone' | 'failed';

/**
 * Write a selection onto the named session, guarded on `endedAt: null` / `deletedAt: null`. It REPORTS how it ended and
 * never claims success it did not have: the request's own selection disappears when the request ends, so a caller told
 * "stored" for a write that did not land would run its next call in the old selection (#5857 blind and second seats).
 */
export async function saveSessionSelection(db: PrismaClient, sessionId: string, patch: SessionSelectionPatch): Promise<SessionSelectionOutcome> {
  try {
    const { count } = await db.session.updateMany({ where: { id: sessionId, endedAt: null, deletedAt: null }, data: patch });
    return count === 1 ? 'stored' : 'gone';
  } catch {
    return 'failed';
  }
}
