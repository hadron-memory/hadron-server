/**
 * `attachableMemories`: the attachable-memory picker's search door.
 *
 * Moved verbatim out of `core`'s `memoryQueries` (resolvers.query.memory.ts) (#6153): the field is a one-line delegation
 * to `attachableMemoriesPage`, the picker `platform` judges beside `attachMemoryToApp`, and the memory layer imports
 * nothing from the modules above it. The composed `Query` map spreads this map; the field, its gates and its answers
 * are unchanged.
 */
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { attachableMemoriesPage } from './resolvers.mutation.appMemory.js';

export const appMemoryQueries = {
    /** #5393 (cor:dmo:060:22): the attachable-memory picker's search door; judged in `attachableMemoriesPage`. */
    attachableMemories: (
      _: unknown,
      args: { appRef: string; query?: string | null; limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => attachableMemoriesPage(ctx, args),
};
