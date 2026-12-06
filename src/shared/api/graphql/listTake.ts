/**
 * #6153: the page size of a list resolver. It belongs to no module (every module's lists use it), so it lives in
 * `shared`. Moved verbatim from `core/api/graphql/schema/resolvers.helpers.ts`.
 */

// Standard page bounds for the uniform `<entity>s(filter, orgId, limit,
// offset)` list queries — default 20 (#2211), cap
// 200. `limit: 0` is preserved (an empty page with just `total` — the cheap
// count, same contract as memoryNodes). Spec: cor:api:120:02.
export const LIST_PAGE_DEFAULT = 20;

export const LIST_PAGE_MAX = 200;

export function clampListTake(limit?: number | null): number {
  if (limit == null) return LIST_PAGE_DEFAULT;
  return Math.min(LIST_PAGE_MAX, Math.max(0, limit));
}
