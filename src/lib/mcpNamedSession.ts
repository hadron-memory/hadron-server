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
import type { PrismaClient } from '../generated/prisma/index.js';
import type { AuthContext } from '../middleware/auth.js';
import type { Context } from '../api/graphql/schema/resolvers.js';
import { isAppParticipant } from '../api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../mcp/access-control.js';
import { getMemberOrgIds } from './auth/memberOrgIds.js';
import { canReadScope } from './scopes.js';
import type { RestoredMcpSelection } from './mcpSessionState.js';

/** The header that names a session on a request (any spelling `bindPresentedSession` acts on). */
export const SESSION_HEADER = 'x-hadron-session';

/** Every tools/call message of a request body (one, or a batch). */
function toolCalls(body: unknown): Array<{ params: { arguments?: Record<string, unknown> } }> {
  const items = Array.isArray(body) ? body : [body];
  return items.filter(
    (m): m is { params: { arguments?: Record<string, unknown> } } =>
      typeof m === 'object' && m !== null && (m as { method?: unknown }).method === 'tools/call'
      && typeof (m as { params?: unknown }).params === 'object' && (m as { params?: unknown }).params !== null,
  );
}

function trimmedName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t.length > 0 ? t : null;
}

/**
 * The one session a request names: the header, or the `session` argument of its tool calls.
 * `conflict` is true when the request names two different ones (the header and an argument that differ, or two calls
 * of one batch naming different sessions), because one request carries ONE resolved selection and honouring either
 * would be a guess. A conflict is refused before anything is read or written (cor:aut:020:02, cor:acl:020:01).
 */
export function namedSessionOfRequest(
  headerValue: string | string[] | undefined,
  body: unknown,
): { name: string | null; conflict: boolean } {
  const names = new Set<string>();
  const header = trimmedName(Array.isArray(headerValue) ? headerValue[0] : headerValue);
  if (header) names.add(header);
  for (const call of toolCalls(body)) {
    const arg = trimmedName(call.params.arguments?.session);
    if (arg) names.add(arg);
  }
  if (names.size > 1) return { name: null, conflict: true };
  return { name: names.size === 1 ? [...names][0] : null, conflict: false };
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
    select: { appId: true, memoryId: true, selectedOrganizationId: true, selectedScopeId: true, deletedAt: true },
  });
  // The shared binding check does not look at a soft delete; a deleted session is not one of the caller's open sessions.
  if (!row || row.deletedAt) return null;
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

/**
 * Write a selection onto the named session. Best-effort like the client store it stands in for: the selection already
 * applies to this request, so a storage failure must not fail the tool call the caller made. A session that has ended
 * since the request began is left alone (guarded on `endedAt: null`).
 */
export async function saveSessionSelection(db: PrismaClient, sessionId: string, patch: SessionSelectionPatch): Promise<void> {
  try {
    await db.session.updateMany({ where: { id: sessionId, endedAt: null, deletedAt: null }, data: patch });
  } catch {
    // See above.
  }
}
