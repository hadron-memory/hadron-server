/**
 * #1012 — durable MCP selections (active App, active memory) for a client
 * instance, so they survive the reconnect that #1005 discovered wipes them.
 *
 * ## Why this exists
 *
 * `activeAppByMcpSession` and `activeMemoryUrn` live for exactly one MCP
 * TRANSPORT session. Clients re-initialize transparently after a server
 * restart, so both silently evaporate mid-conversation. #1009 made that loss
 * legible, and recoverable for callers holding a Hadron session id
 * (`adoptAppFromSession`). This module is the remedy for everyone the session
 * anchor does not reach — most importantly plain memory work, which has no
 * session at all and whose only prior remedy was "re-select after every
 * restart, forever".
 *
 * ## The key
 *
 * `(userId, clientKey)`, never the MCP session id — that id is precisely what
 * does not survive. `clientKey` is the CALLER'S OWN stable instance id, sent as
 * the `X-Hadron-Client-Id` header; the server treats it as opaque.
 *
 * Per-CLIENT, not per-user (Holger, 2026-08-16): one person may drive Claude
 * Desktop, Cursor and the CLI at once. A per-user row would let one of them
 * switch the others' active App mid-conversation — turning a LOST selection
 * into a SILENTLY WRONG one, which is a worse failure than the one being fixed.
 *
 * Narrowed for OAuth callers only (Holger, 2026-11-20, #2605 ruling 7): an OAuth
 * caller whose client has NO record of its own starts from a copy of the user's
 * last explicit selection (`USER_DEFAULT_CLIENT_KEY`). A client that has a
 * record is still never changed by another client, and a caller on an API key
 * neither reads nor feeds the per-user record. That includes a key MINTED BY an
 * OAuth-issued key: it carries no OAuth client (`AuthContext.oauthClientId`).
 * The per-user record always holds one client's whole selection.
 *
 * A client that sends no header is keyed on the OAuth client its credential was
 * issued to (#2605, `selectionClientKey`): no client application sends the
 * header, and a connector user cannot add one. A caller with neither (a portal
 * or legacy user key, a JWT) is not persisted at all and keeps the pre-#1012
 * in-memory behaviour.
 *
 * ## Storage is not authorization
 *
 * A stored selection is a CACHE OF A CHOICE. It can outlive the membership that
 * justified it, so both pointers are re-authorized on every load — the App
 * through the SHARED `isAppParticipant` predicate (the #1007 review finding: a
 * bespoke member-row check drifts from the gate beside it), the memory through
 * the same read gate every other MCP read uses. A pointer that fails
 * re-authorization is dropped from the result and left alone in the row: the
 * caller simply has no selection, exactly as if they had never made one.
 */

import type { PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import type { Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { isAppParticipant } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../core/mcp/access-control.js';
import { getMemberOrgIds } from '../../auth/lib/auth/memberOrgIds.js';
import { canReadScope } from '../../core/lib/scopes.js';

/** Header carrying the caller's stable client-instance id. */
export const CLIENT_KEY_HEADER = 'x-hadron-client-id';

/**
 * Longest accepted `clientKey`. Opaque to us, so the only real constraint is
 * that a caller cannot use it to write unbounded data.
 */
const MAX_CLIENT_KEY_LEN = 200;

/**
 * Normalize a caller-supplied client id, or `null` when it is unusable.
 *
 * Whitespace-only and over-long values are rejected rather than truncated: a
 * silently truncated key would collide two client instances onto one row, which
 * is the multi-client stomping this design exists to prevent.
 */
export function normalizeClientKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CLIENT_KEY_LEN) return null;
  return trimmed;
}

/**
 * #2605 (ruling 6) — the key a caller's selections are stored under.
 *
 * The caller's own `X-Hadron-Client-Id` when it sends a usable one: that is a client INSTANCE and the narrowest key
 * there is. Otherwise the OAuth client its credential was issued to, as `oauth:<client_id>`: no client application
 * sends the header, and a connector user cannot add one, so without this their selections were lost on every
 * reconnect. Otherwise null, which means "do not persist", as before.
 *
 * A caller could send a header that spells another client's derived key. It reaches only rows of its OWN user (the
 * store is keyed on (userId, clientKey) and the userId comes from the credential), so that is a user pointing one of
 * their clients at another's selection, not a boundary. For the same reason an OAuth client shared by many users
 * never carries a selection between them.
 *
 * #5475 item 4 — a derived key longer than {@link MAX_CLIENT_KEY_LEN} is refused like an over-long header, not
 * hashed or truncated: that caller is not persisted and keeps its selection for the connection only, which is safe.
 * Kept on purpose: every client this server registers is `dcr_` plus 32 hex characters (`src/modules/auth/auth/oauth.ts`,
 * dynamic client registration), so its derived key is 42 characters; only a hand-made `OAuthClient` row with an id
 * over 194 characters reaches the cap. A built-as limit of cor:acl:020:01 (spec FIT on #5475).
 */
export function selectionClientKey(header: unknown, auth: Pick<AuthContext, 'oauthClientId'>): string | null {
  return normalizeClientKey(header) ?? (auth.oauthClientId ? normalizeClientKey(`oauth:${auth.oauthClientId}`) : null);
}

/**
 * #2605 (ruling 7) — the key of a user's own record: the last explicit selection they made from an OAuth client.
 *
 * The empty string, which `normalizeClientKey` never returns, so no `X-Hadron-Client-Id` header can address it.
 * Read and written for OAUTH callers only (`auth.oauthClientId`): a person in a chat app. A caller on a portal or
 * legacy API key neither reads nor feeds it, because the agents sharing one account through API keys must not all
 * follow one record.
 */
export const USER_DEFAULT_CLIENT_KEY = '';

/** A re-authorized selection. Absent fields mean "nothing usable stored". */
export interface RestoredMcpSelection {
  appId?: string;
  /** The restored App's OWN organization (null for a user-owned App) — not a selection. */
  organizationId?: string | null;
  memoryUrn?: string;
  /**
   * Spec 049 Phase 1 — the EXPLICIT `hadron_set_active_org` selection, present
   * only while the caller is still a member of it. Distinct from
   * `organizationId` above, which is derived from the App and outranks this in
   * the ladder (`lib/auth/activeOrg.ts`).
   */
  activeOrgId?: string;
  /** Spec 049 Phase 3 — the `hadron_set_active_scope` selection, present only while the caller may still read it. */
  activeScopeId?: string;
}

/**
 * Load and RE-AUTHORIZE this client's stored selections.
 *
 * Never throws on a storage or authorization problem: a selection is a
 * convenience, and failing a session's boot over one would be a worse outcome
 * than starting without it.
 */
export async function loadMcpSessionState(
  db: PrismaClient,
  auth: AuthContext,
  clientKey: string | null,
): Promise<RestoredMcpSelection> {
  if (!clientKey || !auth.userId) return {};

  try {
    const select = {
      app: {
        select: {
          id: true,
          organizationId: true,
          ownerUserId: true,
          deletedAt: true,
          uninstalledAt: true,
        },
      },
      memory: { select: { id: true, urn: true, deletedAt: true } },
      organization: { select: { id: true, deletedAt: true } },
      scope: true,
    } as const;
    const where = { userId_clientKey: { userId: auth.userId, clientKey } };
    let row = await db.mcpSessionState.findUnique({ where, select });
    // #2605 (ruling 7): an OAuth caller whose client has no record of its own STARTS FROM the user's last explicit
    // selection. The copy gives the client its own record, so nothing another client selects later moves it. What
    // is copied is the stored pointers; they are re-authorized below like any other stored selection.
    if (!row && auth.oauthClientId && (await adoptUserDefault(db, auth.userId, clientKey))) {
      row = await db.mcpSessionState.findUnique({ where, select });
    }
    if (!row) return {};

    const restored: RestoredMcpSelection = {};

    // ── The active scope: lifecycle, then the scope READ gate ───────────────
    if (row.scope && !row.scope.deletedAt) {
      const ctx = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId,
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      } as Context;
      if (await canReadScope(ctx, row.scope)) restored.activeScopeId = row.scope.id;
    }

    // ── The explicit organization: lifecycle, then CURRENT membership ───────
    // The same shared helper the org-scoped queries gate on (`getMemberOrgIds`),
    // so a stored selection can never outlive the membership that justified it.
    const org = row.organization;
    if (org && !org.deletedAt) {
      const memberOrgIds = await getMemberOrgIds(db, auth.userId, auth.impersonation?.orgId);
      if (memberOrgIds.includes(org.id)) restored.activeOrgId = org.id;
    }

    // ── The App: lifecycle, then the SHARED participation gate ──────────────
    const app = row.app;
    if (app && !app.deletedAt && !app.uninstalledAt) {
      const ctx = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId,
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      } as Context;
      if (await isAppParticipant(ctx, app)) {
        restored.appId = app.id;
        restored.organizationId = app.organizationId;
      }
    }

    // ── The memory: the ordinary read gate ──────────────────────────────────
    // Checked against the caller as they are NOW, and deliberately AFTER the
    // App is restored above, since canReadMemory consults App-derived access:
    // restoring the App first is what lets an app-scoped memory selection
    // survive alongside it.
    const memory = row.memory;
    if (memory && !memory.deletedAt) {
      const authForRead: AuthContext = restored.appId
        ? { ...auth, appId: restored.appId, organizationId: restored.organizationId ?? undefined }
        : auth;
      if (await canReadMemory(db, authForRead, memory.id)) {
        restored.memoryUrn = memory.urn;
      }
    }

    return restored;
  } catch {
    // A restore is best-effort by construction — see the doc comment.
    return {};
  }
}

/**
 * Persist this client's active-App selection. No-op without a `clientKey`
 * (the client did not opt in) or a user principal.
 *
 * Best-effort: the in-memory selection has already been applied by the caller,
 * so a storage failure must not fail the tool call the user actually made. It
 * degrades to pre-#1012 behaviour — the selection holds for this connection and
 * is simply not restored after the next reconnect.
 */
export async function saveActiveApp(
  db: PrismaClient,
  auth: AuthContext,
  clientKey: string | null,
  appId: string,
): Promise<void> {
  await upsertSelection(db, auth, clientKey, { appId });
}

/** Persist this client's active-memory selection. Same contract as {@link saveActiveApp}. */
export async function saveActiveMemory(
  db: PrismaClient,
  auth: AuthContext,
  clientKey: string | null,
  memoryId: string,
): Promise<void> {
  await upsertSelection(db, auth, clientKey, { memoryId });
}

/**
 * Persist — or with `null`, CLEAR — this client's explicit active-organization
 * selection (spec 049 Phase 1). Same contract as {@link saveActiveApp}.
 */
export async function saveActiveOrg(
  db: PrismaClient,
  auth: AuthContext,
  clientKey: string | null,
  organizationId: string | null,
): Promise<void> {
  await upsertSelection(db, auth, clientKey, { organizationId });
}

/** Persist — or with `null`, CLEAR — this client's active-scope selection (spec 049 Phase 3). */
export async function saveActiveScope(
  db: PrismaClient,
  auth: AuthContext,
  clientKey: string | null,
  scopeId: string | null,
): Promise<void> {
  await upsertSelection(db, auth, clientKey, { scopeId });
}

/** The four stored pointers, as one client holds them. */
const SELECTION_POINTERS = { appId: true, memoryId: true, organizationId: true, scopeId: true } as const;

/**
 * #2605 (ruling 7) — give a client that has no record a copy of the user's own record, if there is one. Returns
 * whether the client may now have a record worth reading: true after a copy, and after losing the race to a
 * concurrent open of the same client (the unique (userId, clientKey) kept the other copy). False when the user has
 * no record, when that record holds no selection at all (#5475 item 6), or when a copied pointer was deleted between
 * the read and the copy; the client then has no record, which is what it had. Any other failure propagates, and the
 * caller's restore answers "nothing usable stored".
 *
 * A record whose four pointers are all null (a scope cleared on a fresh client, then copied) is no selection: copying
 * it would give the new client an empty record of its own, and it would then never start from the user's next real
 * selection. So it is not adopted, and nothing is written. Exported for its direct pins (#5475 item 5a).
 */
export async function adoptUserDefault(db: PrismaClient, userId: string, clientKey: string): Promise<boolean> {
  const own = await db.mcpSessionState.findUnique({
    where: { userId_clientKey: { userId, clientKey: USER_DEFAULT_CLIENT_KEY } },
    select: SELECTION_POINTERS,
  });
  if (!own || Object.values(own).every((pointer) => pointer === null)) return false;
  try {
    await db.mcpSessionState.create({ data: { userId, clientKey, ...own } });
    return true;
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'P2002') return true; // lost the race: the other open's copy is there to read
    if (code === 'P2003') return false; // a pointer was deleted under us: nothing to adopt
    throw err;
  }
}

/** Shared upsert for the selections — one row per (user, client instance). */
async function upsertSelection(
  db: PrismaClient,
  auth: AuthContext,
  clientKey: string | null,
  patch: { appId?: string; memoryId?: string; organizationId?: string | null; scopeId?: string | null },
): Promise<void> {
  if (!clientKey || !auth.userId) return;
  try {
    await upsertOne(db, auth.userId, clientKey, patch);
  } catch (err) {
    // Best-effort (see saveActiveApp): never fail the caller's actual operation, but say so (#5475 item 3).
    logSelectionFailure('mcp_selection.save_failed', err);
  }
  // #2605 (ruling 7): an OAuth caller's explicit selection is also the user's last one, which a client of theirs
  // with no record of its own starts from. An API-key caller's selection stays in its own record only.
  if (auth.oauthClientId) await copyToUserDefault(db, auth.userId, clientKey);
}

/**
 * #2605 (ruling 7) — make the user's record a copy of this client's WHOLE selection, not just the field that changed.
 * Each save writes one field, so patching the per-user record field by field would leave it holding the App one
 * client chose and the memory another chose: a starting point no client ever had. Copying the whole row keeps it
 * one client's selection. Best-effort like every save here.
 */
async function copyToUserDefault(db: PrismaClient, userId: string, clientKey: string): Promise<void> {
  try {
    const current = await db.mcpSessionState.findUnique({
      where: { userId_clientKey: { userId, clientKey } },
      select: SELECTION_POINTERS,
    });
    if (!current) return;
    await upsertOne(db, userId, USER_DEFAULT_CLIENT_KEY, current);
  } catch (err) {
    // See the doc comment: never fail the caller's actual operation, but say so (#5475 item 3).
    logSelectionFailure('mcp_selection.copy_default_failed', err);
  }
}

/**
 * #5475 item 3 — one warn line for a swallowed store failure: the step, and the Prisma error code when there is one.
 * Never the user id, the client key or a row value: a client key can be a caller's own instance id, and the line is
 * there to show that writes fail, not whose.
 */
function logSelectionFailure(step: 'mcp_selection.save_failed' | 'mcp_selection.copy_default_failed', err: unknown): void {
  const raw = (err as { code?: unknown } | null)?.code;
  const code = typeof raw === 'string' && /^P\d{4}$/.test(raw) ? raw : 'none';
  console.warn(step, { code });
}

/** One row's upsert. Throws on failure: each caller logs its own step. */
async function upsertOne(
  db: PrismaClient,
  userId: string,
  clientKey: string,
  patch: { appId?: string | null; memoryId?: string | null; organizationId?: string | null; scopeId?: string | null },
): Promise<void> {
  await db.mcpSessionState.upsert({
    where: { userId_clientKey: { userId, clientKey } },
    create: { userId, clientKey, ...patch },
    update: patch,
  });
}
