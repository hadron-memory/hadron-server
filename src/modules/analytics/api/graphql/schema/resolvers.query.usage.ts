/**
 * The two usage read queries of the `analytics` module: `usageActivity` and `nodeUsage`.
 *
 * Moved verbatim out of `core`'s `memoryQueries` (resolvers.query.memory.ts) and `nodeQueries` (resolvers.query.node.ts)
 * (#6153): they read `analytics`' usage tables through `analytics`' own code, and the memory layer imports nothing
 * from the modules above it. The composed `Query` map spreads this map; the fields, their gates and their answers are
 * unchanged.
 */
import { type Context, resolveReadableMemoryId, getAccessibleMemoryIds, nonNegativeTake, requireRole } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { type UsageActivityBucketSize, getUsageActivity, isValidTimeZone, resolveWindow } from '../../../lib/usageActivity.js';
import { MAX_MEMORY_SCOPE_REFS } from '../../../../core/lib/memoryScopeRefs.js';
import { projectUsageRowsFor } from './resolvers.usageProjection.js';

export const usageQueries = {
    /**
     * #796 — read/write activity counts bucketed by time. #805 widened the
     * memory scope from one memory to a union of several.
     *
     * Two scopes. Default (no `memoryRefs`): the caller's OWN events across
     * everything they touched — needs only an authenticated user, since a user
     * reading their own activity discloses nothing. With `memoryRefs`: every
     * user's events attributed to ANY of those memories, each ref gated on
     * MEMORY READ ACCESS — the same gate `memoryUsageSummary` and
     * `usageEvents(memoryRef:)` use, so the three memory-scoped usage surfaces
     * stay in parity. That reveals other users' activity VOLUMES to any reader
     * of the memory — a deliberate call (Holger, #796), and strictly less than
     * the per-node counts `memoryUsageSummary` already exposes to the same
     * audience.
     *
     * Denied and nonexistent are indistinguishable — a ref the caller can't
     * read is silently DROPPED from the union rather than failing the query
     * (#805), which keeps the anti-enumeration posture: a list of 3 refs
     * answers identically whether the third is foreign, deleted, or a PK that
     * never existed. Consequence worth knowing at the call site: the result
     * doesn't say WHICH refs contributed. A malformed ref still throws — a
     * shape error discloses nothing about what exists.
     *
     * Passing `memoryRefs` at all selects the memory scope, so an explicitly
     * EMPTY list is the empty union (`[]`), never a silent fallback to own
     * activity — that would mislabel one user's data as the memories'.
     */
    usageActivity: async (
      _: unknown,
      {
        from,
        to,
        bucket,
        memoryRefs,
        timeZone,
      }: {
        from?: string | null;
        to?: string | null;
        bucket?: UsageActivityBucketSize | null;
        memoryRefs?: string[] | null;
        timeZone?: string | null;
      },
      ctx: Context,
    ) => {
      const tz = timeZone ?? 'UTC';
      if (!isValidTimeZone(tz)) {
        throw new GraphQLError(`Unknown IANA time zone: ${tz}`, {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      const window = resolveWindow(from, to);
      if (!window) {
        throw new GraphQLError(
          'Invalid window: `from` and `to` must be ISO-8601 timestamps with from < to.',
          { extensions: { code: 'BAD_USER_INPUT' } },
        );
      }

      const scope = { ...window, bucket: bucket ?? 'DAY', timeZone: tz } as const;

      if (memoryRefs) {
        // Loud on the QUERY path: an over-long list is caller error, and the
        // gate below is one resolve + one access check per ref. The widget
        // provider truncates instead — its list is untrusted config JSON.
        if (memoryRefs.length > MAX_MEMORY_SCOPE_REFS) {
          throw new GraphQLError(
            `Too many memoryRefs (max ${MAX_MEMORY_SCOPE_REFS}).`,
            { extensions: { code: 'BAD_USER_INPUT' } },
          );
        }
        // Two dedupes, doing different jobs. The first drops byte-identical
        // repeats so they aren't resolved twice (cheap, not load-bearing). The
        // second is the one that matters: PK and URN forms of the SAME memory
        // are distinct strings, so both survive the first and both resolve —
        // only deduping the RESOLVED ids keeps that memory out of the `IN` list
        // twice (PR #808 review, Copilot).
        const resolved = await Promise.all(
          [...new Set(memoryRefs)].map((ref) => resolveReadableMemoryId(ctx, ref)),
        );
        const memoryIds = [...new Set(resolved.filter((id): id is string => id !== null))];
        if (memoryIds.length === 0) return [];
        return getUsageActivity(ctx.db, { ...scope, memoryIds });
      }

      // Own-activity scope. An App-key caller has no userId, so there is no
      // "own activity" to report — empty, not an error (as dashboardWidgets).
      // #876 class sweep: this fallback aggregates the target's activity
      // across ALL memories and orgs, so it is identity-scoped too. (The
      // memory-scoped branch above is gated by resolveReadableMemoryId and
      // stays available.)
      if (!ctx.userId || ctx.impersonation) return [];
      return getUsageActivity(ctx.db, { ...scope, userId: ctx.userId });
    },

    /**
     * Usage events for a node loc, most recent first.
     *
     * @deprecated Use `usageEvents(loc: <loc>)` — see the `@deprecated`
     * directive on the schema field. `usageEvents`' `loc` argument is the SAME
     * verbatim exact `nodeLoc` match under the same gate, so the migration is
     * a rename; it is additionally a strict superset (PK / fully-qualified URN
     * refs via `nodeId`, `type`, `memoryId`, `offset`). NOT `nodeId: <loc>`:
     * that slot is shape-classified, and a hierarchical loc (≥3 colon
     * segments, e.g. a spec citation) qualifies as node-URN shape and routes
     * to ref resolution instead (PR-986 review, Codex P2).
     *
     * Deprecated for REDUNDANCY, not because it is unsafe — it is gated (below)
     * and stays supported. Keep it working: the deprecation is a signpost for
     * clients, and this resolver is the only thing standing behind any caller
     * that hasn't migrated. Delete only after a deprecation window, and only
     * once portal / CLI / docs are re-checked for callers.
     *
     * `loc` names no memory, so this is a CROSS-MEMORY exact `nodeLoc` match —
     * the same verbatim semantics as `usageEvents(loc: <loc>)`, bounded to
     * the memories the caller may read. It is a filter, not a lookup: an
     * unknown loc yields `[]` rather than NODE_NOT_FOUND. A bare loc cannot
     * disambiguate the same loc in two memories; `usageEvents(nodeRef: <PK|URN>)`
     * is the memory-precise form.
     *
     * Access control (#802): this resolver previously had NO gate at all —
     * neither `requireRole` nor memory scoping — so any caller could read any
     * tenant's usage events for any loc they could guess. It now mirrors its
     * siblings (`usageEvents` #250, `memoryUsageSummary`, `nodeRevisions`
     * #602): `requireRole(READER)`, which also rejects App-key callers
     * (`roles: []` — App usage reads go through MCP, not GraphQL), plus
     * `getAccessibleMemoryIds` scoping.
     *
     * Scoping is on the denormalized `UsageEvent.memoryId` COLUMN, not a
     * `node: { memoryId }` relation join: `nodeId` is `SetNull`, so a join
     * drops every event whose node has since been deleted — the loss #796
     * moved `usageEvents` / `memoryUsageSummary` onto the column to prevent.
     * An event with a NULL `memoryId` (its node was already gone at backfill
     * time) is excluded by the `IN`, exactly as in `usageEvents`, so the two
     * surfaces stay in parity.
     *
     * Non-disclosure: an unreadable loc and a nonexistent one are both `[]` —
     * never a thrown Forbidden, matching `memoryUsageSummary` / `usageActivity`.
     */
    nodeUsage: async (_: unknown, { loc, limit }: { loc: string; limit?: number }, ctx: Context) => {
      requireRole(ctx, 'READER');
      // `string[] | null`, where null means "unrestricted (no filter)". Every
      // branch returns an explicit list today — ADMIN/OWNER included, so the
      // personal/private carve-out still applies — so the `!== null` guard is
      // defensive for the type contract rather than a live path.
      const accessibleMemoryIds = await getAccessibleMemoryIds(ctx);
      const rows = await ctx.db.usageEvent.findMany({
        where: {
          nodeLoc: loc,
          memoryId: { in: accessibleMemoryIds },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: nonNegativeTake(limit),
      });
      // #3688: a loc names a resource, so other principals' rows are volumes only (cor:acl:090:01, ruling 0246).
      return projectUsageRowsFor(ctx, rows);
    },
};
