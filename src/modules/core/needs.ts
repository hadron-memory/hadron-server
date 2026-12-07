/**
 * What `core` needs from outside itself (#6153, decision D2): its typed register.
 *
 * `core` owns nodes and memories. Modules above it protect some of them: `specs` holds the specs of a minted corpus
 * (minted-spec permanence), `platform` holds a memory that contains a question. `core` may import neither, so it
 * declares the MOMENTS at which a node or a memory is about to go, and those modules fill them. The composition
 * (`src/composition/hooks.ts`) does the filling; the functions `core`'s own code and the modules above call are in
 * `lib/guardMoments.ts`.
 *
 * | Moment | Asked | Fillers, in order | Answer |
 * |---|---|---|---|
 * | `beforeNodesLeaveMemory` | before node rows are deleted from a memory or moved out of it | `specs` | the nodes it protects |
 * | `beforeNodeMarksChange` | before a write that sets a node's `tags` or `role` | `specs` | the nodes whose change it protects against |
 * | `beforeMemoryRemoved` | before a memory is deleted, directly or by its owner's cascade | `platform`, then `specs` | a refusal, or none |
 *
 * With no filler a moment does nothing: that is a server without the modules above, which has nothing to protect.
 *
 * **What every filler can rely on, and must keep to** (an in-transaction operation states the locks it takes;
 * addition B to decision D5):
 * - It runs inside the caller's transaction, at READ COMMITTED, before the write. Fillers run one after another in
 *   the order they were provided, and a filler that answers a protection or a refusal ends the run where the caller
 *   refuses.
 * - A filler ANSWERS a protection; `core` raises it. A filler that throws fails the caller's transaction with its
 *   own error, unmarked (a conflict it found, or a fault); no later filler runs.
 * - **Locks a filler of the first two moments may take, in this order:** the given node rows `FOR NO KEY UPDATE`
 *   in id order (the strength a soft delete's own `UPDATE` takes, so it adds no new wait), then the memory row
 *   `FOR SHARE`. It takes none when `readOnly` is set.
 * - **The caller of `beforeMemoryRemoved` holds the memory row `FOR UPDATE` first** when `locked` is true; a filler
 *   may re-enter it `FOR SHARE` and locks no node row. When `locked` is false the ask is a fail-fast preflight
 *   outside the removal's transaction: `db` may be a plain client, nothing is locked, and a filler may leave the
 *   question to the locked ask that follows.
 */
import type { Prisma } from '../../generated/prisma/index.js';
import { defineNeeds, type Several } from '../../shared/lib/needs.js';

/** A node a filler protects, named so that a refusal can say which. */
export interface ProtectedNode {
  id: string;
  loc: string;
}

/** What a filler of the first two moments answers. */
export interface ProtectedNodes {
  /** The given nodes this filler protects; empty when it protects none of them. */
  nodes: ProtectedNode[];
  /** The refusal for an operation that may not leave them out. Called only when `nodes` is not empty. */
  refusal(op: string): Error;
}

/** Node rows are about to be deleted from a memory, soft or hard, or moved out of it. */
export interface NodesLeavingMemory {
  /** The memory the rows leave. */
  memoryId: string;
  /** The COMPLETE set of rows the operation takes from the memory (descendants; tombstones for a hard delete). */
  nodeIds: readonly string[];
  /** A plan of the operation in a read-only transaction: the same answer, with no lock taken. */
  readOnly: boolean;
}

/** A node's `tags` and `role` after a proposed write; an omitted field is left as it is. */
export interface NodeMarkerChange {
  id: string;
  tags?: readonly string[];
  role?: string | null;
}

/** A write is about to set `tags` or `role` on nodes of one memory. */
export interface NodeMarksChanging {
  memoryId: string;
  changes: readonly NodeMarkerChange[];
}

/** The client a filler of `beforeMemoryRemoved` reads with: a transaction, or a plain client for a preflight. */
export type MemoryRemovalDb = Pick<Prisma.TransactionClient, 'node' | 'memory' | '$queryRaw'>;

/** A memory is about to be deleted. */
export interface MemoryRemoval {
  memoryId: string;
  /** The operation in the refusal's words, as in "Refused to <op> …". */
  op: string;
  /** A hard removal, which erases the memory's tombstones too. */
  includeTombstones: boolean;
  /** The way forward the refusal names, where the caller has a better one than the filler's default. */
  remedy?: string;
  /** Whether the caller holds the memory row `FOR UPDATE` in this transaction. False for a fail-fast preflight. */
  locked: boolean;
}

export interface CoreNeeds {
  beforeNodesLeaveMemory: Several<(tx: Prisma.TransactionClient, leaving: NodesLeavingMemory) => Promise<ProtectedNodes>>;
  beforeNodeMarksChange: Several<(tx: Prisma.TransactionClient, changing: NodeMarksChanging) => Promise<ProtectedNodes>>;
  beforeMemoryRemoved: Several<(db: MemoryRemovalDb, removal: MemoryRemoval) => Promise<Error | null>>;
}

export const coreNeeds = defineNeeds<CoreNeeds>('core', {
  beforeNodesLeaveMemory: { several: true },
  beforeNodeMarksChange: { several: true },
  beforeMemoryRemoved: { several: true },
});
