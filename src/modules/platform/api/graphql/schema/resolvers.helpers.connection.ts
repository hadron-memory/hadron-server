/**
 * Resolver helpers for an organization's mailbox and calendar connections.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and connections are `platform`'s.
 */
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import type { ToolCalendarEvent } from '../../../lib/emailClient.js';
import { requireOrgRole } from '../../../lib/auth/appParticipantRead.js';

/**
 * An org's live exchange connections, for whoever may manage them: org ADMIN or
 * OWNER, or a platform admin, under `requireOrgRole` (impersonation included).
 * The ONE list predicate: `Query.exchangeConnections` refuses with its
 * FORBIDDEN, and `Organization.exchangeConnections` masks that refusal to `[]`
 * (hadron-internal#18), so the two surfaces always admit the same callers and
 * return the same rows in the same order.
 */
export async function listOrgExchangeConnections(ctx: Context, orgId: string) {
  const scope = await orgExchangeConnectionScope(ctx, orgId);
  return ctx.db.exchangeConnection.findMany(scope);
}

/**
 * The admission and the row scope of `listOrgExchangeConnections`, built once so
 * the list and `Query.exchangeConnectionsPage` (#2213) can never disagree about
 * who sees which rows. Refuses before returning a scope, so a count or a page
 * built from it is never read for a denied caller.
 */
export async function orgExchangeConnectionScope(ctx: Context, orgId: string) {
  await requireOrgRole(ctx, orgId, 'ADMIN');
  return {
    where: { organizationId: orgId, deletedAt: null },
    // The id tiebreak makes rows created in the same millisecond come back in
    // one order on every read, so the two surfaces agree row for row.
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  };
}

/**
 * Map a tool CalendarEvent (lowercase response vocabulary on the wire) to
 * the GraphQL shape (CalendarEventResponse enum values are uppercase). The
 * ONE mapper both the query and mutation resolvers use, so the wire→schema
 * translation cannot drift between the two surfaces.
 */
export function mapToolCalendarEvent(e: ToolCalendarEvent) {
  return {
    ...e,
    attendees: e.attendees.map((a) => ({ ...a, response: a.response.toUpperCase() })),
    myResponse: e.myResponse ? e.myResponse.toUpperCase() : null,
  };
}
