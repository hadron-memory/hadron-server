/**
 * #5711 — the whole spec reference lists as a CLIENT reads them: every page of `specBacklinksPage` /
 * `specUnresolvedReferencesPage`, followed to the end (cor:api:120:04). Same call shape as a resolver. #6153: calls
 * `specs`' own query map, the same functions the composed `Query` map spreads, so this helper imports nothing above
 * `specs`.
 */
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { specCorpusQueries } from '../api/graphql/schema/resolvers.specCorpus.js';

type Row = Awaited<ReturnType<typeof specCorpusQueries.specBacklinksPage>>['items'][number];

/**
 * Follow a paged list to its end. #5767: refuses rather than loops on an empty page that says more rows remain (it
 * would ask for the same offset forever), and refuses a walk whose row count differs from the list's own `total`.
 * The first page's `total` is the list's total (cor:api:120:04): a later page reporting another one, more rows than
 * it, or `hasMore: true` once the rows reach it is refused too, so the walk always ends (#5837 blind P2).
 */
export async function drain<R = Row>(page: (offset: number) => Promise<{ items: R[]; hasMore: boolean; total: number }>): Promise<R[]> {
  const all: R[] = [];
  let first: number | undefined;
  for (;;) {
    const offset = all.length;
    const { items, hasMore, total } = await page(offset);
    first ??= total;
    if (total !== first) {
      throw new Error(`drain: the page at offset ${offset} says total ${total} but the first page said total ${first}.`);
    }
    if (items.length === 0 && hasMore) {
      throw new Error(`drain: an empty page at offset ${offset} says hasMore: true, so the walk cannot advance.`);
    }
    all.push(...items);
    if (hasMore && all.length >= total) {
      throw new Error(`drain: ${all.length} rows drained, the list's total is ${total}, but the page says hasMore: true.`);
    }
    if (!hasMore) {
      if (all.length !== total) throw new Error(`drain: drained ${all.length} rows but the list's total is ${total}.`);
      return all;
    }
  }
}

export const allBacklinks = (_: null, args: { memoryRef: string; loc: string }, ctx: Context): Promise<Row[]> =>
  drain((offset) => specCorpusQueries.specBacklinksPage(null, { ...args, limit: 200, offset }, ctx));

export const allUnresolved = (_: null, args: { memoryRef: string }, ctx: Context): Promise<Row[]> =>
  drain((offset) => specCorpusQueries.specUnresolvedReferencesPage(null, { ...args, limit: 200, offset }, ctx));
