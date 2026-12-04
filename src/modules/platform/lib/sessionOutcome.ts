import { Prisma } from '../../../generated/prisma/index.js';
import type { Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { isBillingOnlyPrincipal } from '../../auth/lib/auth/billingRole.js';
import { requireSessionWriteAccess } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { serializeJson } from '../../../shared/integrations/db/provider.js';
import { oauthSurfaceRefusal, oauthSurfaceRefusalMessage, type OAuthSurfaceRefusal } from '../../auth/middleware/auth.js';
import { jsonKeyReservedMessage, reservedJsonKeyArgPath } from '../../../shared/lib/jsonKeyReserved.js';
import { preserveHeartbeatIfLapsed } from './sessionActivity.js';

/**
 * #2896 — what a session's outcome report answers. The ONE implementation behind both doors: `POST /sessions/:id/outcome`
 * (edge devices and webhooks) and the GraphQL mutation `recordSessionOutcome` (the CLI, cor:api:240:02). Each door maps
 * a result onto its own wire shape; no rule lives in either. A refusal is returned, never thrown, so the REST route keeps
 * its exact status and body, and any other failure (a database fault) still throws and is the caller's to report.
 */
export type SessionOutcomeResult =
  | { kind: 'ok'; sessionId: string }
  | { kind: 'out_of_range' }
  | { kind: 'oauth_surface'; refusal: OAuthSurfaceRefusal }
  | { kind: 'no_credential' }
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'json_key_reserved'; path: string };

/**
 * Report a session's outcome: validate the number, refuse an OAuth credential limited to the MCP surface, require SOME
 * credential, then take the one shared session-write gate (`requireSessionWriteAccess`, cor:dmo:070:05, strict owner
 * cor:acl:010:02) and write `outcome`, `outcomeRef` and `outcomeMeta`. The order is the route's: a refusal returns before
 * any write, so no outcome, metadata or liveness moves.
 *
 * `resolveCtx` is called only after the range check, because the REST route resolves its credential (database lookups)
 * after it, and a bad number has always answered 400 without touching the credential.
 */
export async function recordSessionOutcome(
  db: Context['db'],
  resolveCtx: () => Promise<Context>,
  input: { sessionId: string; outcome: unknown; outcomeRef?: string | null; outcomeMeta?: unknown },
): Promise<SessionOutcomeResult> {
  const { sessionId, outcome, outcomeRef, outcomeMeta } = input;
  if (typeof outcome !== 'number' || !(outcome >= 0 && outcome <= 1)) return { kind: 'out_of_range' };

  const ctx = await resolveCtx();
  const refusal = oauthSurfaceRefusal(ctx, 'account');
  if (refusal) return { kind: 'oauth_surface', refusal };
  // The principal must still hold SOME credential: an anonymous request is a 401, not a 403.
  if (!ctx.userId && !ctx.appId) return { kind: 'no_credential' };
  // #5097: a billing-only principal reaches the two ledger writes and no other surface (before any read of the session).
  if (isBillingOnlyPrincipal(ctx)) return { kind: 'forbidden' };

  const target = await db.session.findUnique({
    where: { id: sessionId },
    select: { appId: true, userId: true, launchOperationId: true, memoryId: true, deletedAt: true },
  });
  if (!target || target.deletedAt) return { kind: 'not_found' };
  try {
    await requireSessionWriteAccess(ctx, target);
  } catch (e) {
    if ((e as { extensions?: { code?: string } })?.extensions?.code !== 'FORBIDDEN') throw e;
    return { kind: 'forbidden' };
  }
  // #5733: after the write gate, before the write; the Json writer would drop the key and store something else.
  const reservedAt = reservedJsonKeyArgPath({ outcomeMeta });
  if (reservedAt !== null) return { kind: 'json_key_reserved', path: reservedAt };

  try {
    await db.session.update({
      where: { id: sessionId },
      data: {
        // #1543 — an outcome report is not anyone driving the session.
        ...(await preserveHeartbeatIfLapsed(db as never, sessionId)),
        outcome,
        outcomeRef,
        outcomeMeta: serializeJson(outcomeMeta) as Prisma.InputJsonValue,
      },
    });
  } catch (e) {
    // Prisma's record-not-found: the session went away between the read and the write.
    if ((e as { code?: string } | null)?.code === 'P2025') return { kind: 'not_found' };
    throw e;
  }
  return { kind: 'ok', sessionId };
}

/**
 * The REST door's answer for each result (`POST /sessions/:id/outcome`, src/server.ts): status and JSON body. Kept beside
 * the operation so the route and its tests read one mapping.
 */
export function mapSessionOutcomeResult(result: SessionOutcomeResult): [number, Record<string, unknown>] {
  switch (result.kind) {
    case 'out_of_range':
      return [400, { error: 'outcome must be a number between 0 and 1' }];
    case 'oauth_surface':
      // #1303: the prose is unchanged; `code` + `reason` make it matchable.
      return [403, { error: oauthSurfaceRefusalMessage(result.refusal, 'This OAuth credential is limited to the MCP surface.'), code: 'FORBIDDEN', ...result.refusal }];
    case 'no_credential':
      return [401, { error: 'A credential is required' }];
    case 'not_found':
      return [404, { error: 'Session not found' }];
    case 'forbidden':
      // A refusal returns before any write: no outcome, metadata or liveness moves.
      return [403, { error: 'Forbidden', code: 'FORBIDDEN' }];
    case 'json_key_reserved':
      // #5733: the path, never a value; nothing is written.
      return [400, { error: jsonKeyReservedMessage(result.path), code: 'JSON_KEY_RESERVED', path: result.path }];
    case 'ok':
      return [200, { ok: true }];
  }
}
