/**
 * #6153: how many memories one request may name. A limit of the memory layer (`listAssets` and the usage queries apply
 * it), so it lives here and not in a module above. Moved verbatim from `analytics/lib/usageActivity.ts`.
 */

/**
 * Cap on how many memories one memory-scoped request may union over (#805).
 * The list rides in from a GraphQL arg AND from widget `config` JSON, so both
 * entry points bound it — the query rejects an over-long list, the widget
 * provider truncates one (untrusted config must degrade, never fail).
 */
export const MAX_MEMORY_SCOPE_REFS = 20;
