/**
 * Loc prefixes on a `:` boundary (#6153: moved down from `platform/lib/grants/writeGrant.ts` and `platform/lib/grants/readGrant.ts`).
 * Both compare only strings (a prefix and a node's loc), so the comparison is `core`'s, and `core`'s node reads ask it without
 * importing `platform`. `prefixCoversLoc` was `grantCoversLoc` there: a loc prefix is `core`'s, the grant is not.
 */

/** `reports:team-progress` covers itself and `reports:team-progress:<anything>`; never `reports:team-progressX`. */
export function prefixCoversLoc(prefix: string, loc: string): boolean {
  return loc === prefix || loc.startsWith(`${prefix}:`);
}

/** #5412: is `loc` inside one of a memory's branch prefixes (the prefix itself, or below it on a `:` boundary, as `memory.write` judges)? */
export function branchAdmitsLoc(prefixes: readonly string[] | undefined, loc: string): boolean {
  return (prefixes ?? []).some((p) => prefixCoversLoc(p, loc));
}
