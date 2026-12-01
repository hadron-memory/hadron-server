/**
 * #5711 — the whole spec reference lists as a CLIENT reads them: every page of `specBacklinksPage` /
 * `specUnresolvedReferencesPage`, followed to the end (cor:api:120:04). Same call shape as a resolver.
 */
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

type Row = Awaited<ReturnType<typeof resolvers.Query.specBacklinksPage>>['items'][number];

/**
 * Follow a paged list to its end. #5767: refuses rather than loops on an empty page that says more rows remain (it
 * would ask for the same offset forever), and refuses a walk whose row count differs from the list's own `total`.
 */
export async function drain<R = Row>(page: (offset: number) => Promise<{ items: R[]; hasMore: boolean; total: number }>): Promise<R[]> {
  const all: R[] = [];
  for (;;) {
    const { items, hasMore, total } = await page(all.length);
    if (items.length === 0 && hasMore) {
      throw new Error(`drain: an empty page at offset ${all.length} says hasMore: true, so the walk cannot advance.`);
    }
    all.push(...items);
    if (!hasMore) {
      if (all.length !== total) throw new Error(`drain: drained ${all.length} rows but the list's total is ${total}.`);
      return all;
    }
  }
}

export const allBacklinks = (_: null, args: { memoryRef: string; loc: string }, ctx: Context): Promise<Row[]> =>
  drain((offset) => resolvers.Query.specBacklinksPage(null, { ...args, limit: 200, offset }, ctx));

export const allUnresolved = (_: null, args: { memoryRef: string }, ctx: Context): Promise<Row[]> =>
  drain((offset) => resolvers.Query.specUnresolvedReferencesPage(null, { ...args, limit: 200, offset }, ctx));
