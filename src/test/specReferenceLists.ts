/**
 * #5711 — the whole spec reference lists as a CLIENT reads them: every page of `specBacklinksPage` /
 * `specUnresolvedReferencesPage`, followed to the end (cor:api:120:04). Same call shape as a resolver.
 */
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

type Row = Awaited<ReturnType<typeof resolvers.Query.specBacklinksPage>>['items'][number];

export async function drain<R = Row>(page: (offset: number) => Promise<{ items: R[]; hasMore: boolean; total: number }>): Promise<R[]> {
  const all: R[] = [];
  for (;;) {
    const { items, hasMore } = await page(all.length);
    all.push(...items);
    if (!hasMore) return all;
  }
}

export const allBacklinks = (_: null, args: { memoryRef: string; loc: string }, ctx: Context): Promise<Row[]> =>
  drain((offset) => resolvers.Query.specBacklinksPage(null, { ...args, limit: 200, offset }, ctx));

export const allUnresolved = (_: null, args: { memoryRef: string }, ctx: Context): Promise<Row[]> =>
  drain((offset) => resolvers.Query.specUnresolvedReferencesPage(null, { ...args, limit: 200, offset }, ctx));
