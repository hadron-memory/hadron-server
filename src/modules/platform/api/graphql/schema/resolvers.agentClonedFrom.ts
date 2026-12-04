/**
 * #2281 — `Agent.clonedFromAgentRef`: the URN of the Agent this one was cloned from (#2245, R145/R146),
 * shown only to a caller who can read that source.
 *
 * It names ANOTHER tenant's Agent, so the parent's read gate is not relied on (#552): the source must
 * pass `readableNestedAgent`, the shared nested-Agent gate. The stored column is a URN with no FK, and a
 * URN is reusable (rename, retire, re-create), so it is only a presence marker here. The source is
 * resolved by IDENTITY: the clone audit row (`newAgentId` -> `sourceAgentId`) written in the clone's own
 * transaction. A replacement Agent that later took the old URN is therefore never authorized or shown.
 * The value returned is the source's CURRENT URN in the canonical emission form `Agent.urn` uses. A non-clone, an unreadable source, a soft-deleted
 * source and a clone with no audit row all answer null, indistinguishably.
 */
import { safeCanonicalUrn, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { readableNestedAgent } from '../../../../../composition/api/graphql/schema/resolvers.types.js';

export async function resolveClonedFromAgentRef(
  parent: { id: string; clonedFromAgentRef?: string | null },
  _args: unknown,
  ctx: Context,
): Promise<string | null> {
  const ref = parent.clonedFromAgentRef;
  if (!ref) return null;
  // Missing or ambiguous identity fails closed: exactly one DISTINCT recorded source across ALL rows
  // (same-source duplicates are one identity), or null. 
  // groupBy keeps DISTINCT and LIMIT in PostgreSQL (the SQL is GROUP BY ... LIMIT 2), so a clone with many
  // duplicate rows costs the same as one with two.
  const audits = await ctx.db.agentCloneAudit.groupBy({
    by: ['sourceAgentId'], where: { newAgentId: parent.id }, orderBy: { sourceAgentId: 'asc' }, take: 2,
  });
  if (audits.length !== 1) return null;
  const audit = audits[0];
  const source = await ctx.db.agent.findUnique({
    where: { id: audit.sourceAgentId },
    select: { id: true, urn: true, deletedAt: true, visibility: true, organizationId: true, ownerUserId: true },
  });
  const readable = await readableNestedAgent(ctx, source);
  return readable ? safeCanonicalUrn('agent', readable.urn) : null;
}

export const agentClonedFromFieldResolvers = {
  Agent: { clonedFromAgentRef: resolveClonedFromAgentRef },
};
