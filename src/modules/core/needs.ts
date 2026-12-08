/**
 * What `core` needs from the modules above it (#6153; decision D2 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`, turn 134 for this slot).
 *
 * `core` owns memories and nodes and imports no module above it. A module above can hold a memory: `platform` holds
 * one that contains a question (a question log is a record that may not vanish with its memory). `core` cannot know
 * that rule, so it declares the MOMENT at which a memory is about to be removed, and the modules above fill it. The
 * composition (`src/composition/hooks.ts`) does the filling; the functions `core`'s own code and the modules above
 * call are in `lib/memoryRemoval.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `beforeMemoryRemoved` | A memory's row is about to be hard-deleted or soft-deleted, directly or by its owner's cascade: does a module above hold it? | `platform` (a memory that contains a question) | No memory is held: a server with no module above `core` has nothing to protect. |
 *
 * **What every filler can rely on, and must keep to** (an in-transaction operation states the locks it takes;
 * addition B to decision D5):
 * - It runs inside the caller's transaction, before the write, with the memory row already locked `FOR UPDATE` by the
 *   caller (which excludes a concurrent node insert into it). It takes no lock of its own and writes nothing.
 * - **A filler that holds the memory throws its own refusal;** otherwise it returns. Fillers run one after another in
 *   the order they were provided, and the first refusal ends the run: no later filler is asked and the caller's
 *   transaction fails with that error, unchanged.
 * - A process that reads the slot without having loaded the composition gets no "nothing holds it": it is refused
 *   (`NeedsNotComposedError`), so a script that forgot the composition cannot remove a held memory.
 */
import type { Prisma } from '../../generated/prisma/index.js';
import { defineNeeds, type Several } from '../../shared/lib/needs.js';

/** The memory about to go, and the words for the operation that removes it (they end up in the refusal's text). */
export interface MemoryRemoval {
  memoryId: string;
  op: string;
}

export interface CoreNeeds {
  beforeMemoryRemoved: Several<(tx: Prisma.TransactionClient, removal: MemoryRemoval) => Promise<void>>;
}

export const coreNeeds = defineNeeds<CoreNeeds>('core', {
  beforeMemoryRemoved: { several: true },
});
