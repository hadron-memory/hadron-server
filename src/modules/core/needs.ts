/**
 * What `core` needs from the modules above it (#6153; decision D2 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`; turn 134 for the first slot, decision D3 for the second).
 *
 * `core` owns memories and nodes and imports no module above it. A module above can hold a memory: `platform` holds
 * one that contains a question (a question log is a record that may not vanish with its memory). `core` cannot know
 * that rule, so it declares the MOMENT at which a memory is about to be removed, and a module above fills it. The
 * composition (`src/composition/hooks.ts`) does the filling; the functions `core`'s own code and the modules above
 * call are in `lib/memoryRemoval.ts`. In the same way it declares the moment at which a memory is about to be given a
 * Git mirror or to be encrypted (`platform` holds one that contains a question log: a mirror could forge its questions,
 * and a question is verified by re-rendering its plaintext); `core`'s doors ask it through `lib/memoryReconfiguration.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `beforeMemoryRemoved` | A memory's row is about to be hard-deleted or soft-deleted, directly or by its owner's cascade: does a module above hold it? | `platform` (a memory that contains a question) | **Refused.** The slot is required: the server does not start, and every removal of a memory throws. |
 * | `beforeMemoryReconfigured` | A memory is about to be given a Git mirror, or to be encrypted: does a module above hold it against that change? | `platform` (a memory that contains a question log) | **Refused.** The slot is required: the server does not start, and the two doors that ask throw. |
 * | `ownedNodeFamilies` | Which families of nodes do the modules above own, and what does each claim at `core`'s generic node doors? (see "Node families a module above owns" below) | `platform` (the boot-prompt family and the question family, in that order) | **Refused.** The slot is required: the server does not start, and every generic node door that asks throws. |
 *
 * **Why an empty slot refuses** (Holger, 2026-12-08, turn 137 of the discussion; the LOCAL review of hadron-server#6273):
 * `cor:dmo:140:04` refuses destroying a memory that holds a question log on every path, and no rule says a server
 * composed without `platform` cannot serve a database that holds one. An absent module must not mean an absent check.
 * So a composition that leaves this slot empty is not a server with nothing to protect; it is one that has not said
 * what protects those memories, and it cannot remove any. Whoever composes a memory-only server fills the slot on
 * purpose. If a second module ever holds memories, the slot needs a kind the register does not have yet (several
 * fillers, and at least one); the one filler then composes the rules meanwhile. `beforeMemoryReconfigured` refuses
 * when empty for the same reason: the doors refuse to mirror or encrypt a memory that holds a question log (#1641 §3.2
 * and §5.4), and a server composed without `platform` can serve a database that holds one.
 *
 * **What the filler can rely on, and must keep to** (an in-transaction operation states the locks it takes;
 * addition B to decision D5):
 * - It runs inside the caller's transaction, before the write, with the memory row already locked `FOR UPDATE` by the
 *   caller (which excludes a concurrent node insert into it). It takes no lock of its own and writes nothing.
 * - **A filler that holds the memory throws its own refusal;** otherwise it returns. The caller's transaction fails
 *   with that error, unchanged.
 * - A process that reads the slot without having loaded the composition is refused as well (`NeedsNotComposedError`),
 *   so a script that forgot the composition cannot remove a held memory. `scripts/modules/check-slot-readers.mjs`
 *   names such a script before it is run.
 *
 * The filler of `beforeMemoryReconfigured` keeps to the same three rules, at the two doors that ask it today, each
 * inside its own transaction and passing that transaction: `updateMemory` asks for `'git-mirror'` only when the update
 * sets a Git source, and `encryptMemory` asks for `'encryption'` only on a first encryption (the flip of a plaintext
 * memory). Both hold the memory row `FOR UPDATE` first, which the question log's creation waits on (its anchor takes
 * the row `FOR SHARE`), so a concurrent log and mirror or encryption cannot both succeed. It is a different question
 * from `beforeMemoryRemoved` (a question log, not any question), so it is a slot of its own. Other paths that make a
 * memory mirrored or encrypted do not ask it.
 *
 * ## Node families a module above owns (decision D3 of the discussion, turns 026, 029 and 083)
 *
 * `core` owns nodes and its doors write any of them: create, update, move, merge, delete, restore, clone. A module
 * above can own a FAMILY of nodes, told apart by their role, that those generic doors must treat differently.
 * `core` does not know the families or their words. It knows two general claims a family can make, and asks every
 * registered family at the place the claim applies; the functions `core`'s code calls are in
 * `lib/ownedNodeFamilies.ts`.
 *
 * | Claim | What it means at `core`'s doors | `platform`'s case |
 * |---|---|---|
 * | {@link OwnerWrittenNodes} | Only the owner's own operation writes such a node. A generic door never produces one, changes one, or turns one into another node; a copy leaves it out. | The compiled boot prompt, written only by a compile. |
 * | {@link KeptRecords} | Such a node is a record that stays where it is, with its history. A generic door never deletes, moves or merges one, nor edits or prunes its history; a copy leaves it out; and the family may reserve the addresses directly under one. | A question and a question log (a log's child addresses are its question codes). |
 *
 * A family may also say how its rows are stored ({@link OwnedNodeFamily.asStored}), that `core`'s internal create
 * writes none of its nodes ({@link OwnedNodeFamily.refuseInternalCreate}), that a direct read of its nodes resolves
 * their includes and leaves their variables as written ({@link OwnedNodeFamily.readsWithVariablesAsWritten}), and how
 * a node captured in an older spelling of its kind is brought forward when it is restored
 * ({@link OwnedNodeFamily.broughtForward}).
 *
 * **Why an empty slot refuses.** The reason is the one above: an absent module must not mean an absent check. Every
 * one of these is a refusal a door makes, or a filter that keeps rows out of a copy. A composition that fills
 * nothing has not said that no family exists, so the doors throw (`NeedsUnfilledError`) and the server does not
 * start. A composition with no module above `core` fills the slot on purpose with a filler that answers no family.
 * One provider answers the whole list, which also fixes the order the families are asked in: where two families are
 * asked at the same place, the first one's refusal is the one the caller sees.
 *
 * **What a family's functions can rely on, and must keep to.** The ones that read take the client they are given,
 * which is the caller's transaction wherever the caller has one; they take no lock and write nothing. A refusal is
 * the family's own error, thrown or returned as stated on each function, and reaches the caller unchanged. The
 * functions that read nothing are called inside loops over rows and must answer at once.
 */
import type { Prisma } from '../../generated/prisma/index.js';
import { defineNeeds } from '../../shared/lib/needs.js';

/** The memory about to go, and the words for the operation that removes it (they end up in the refusal's text). */
export interface MemoryRemoval {
  memoryId: string;
  op: string;
}

/** The memory about to be changed, and the change: given a Git mirror, or encrypted. The filler words its refusal by it. */
export interface MemoryReconfiguration {
  memoryId: string;
  change: 'git-mirror' | 'encryption';
}

/** The client a family reads node rows with: the caller's transaction, or a plain client where the caller has none. */
export type NodeFamilyReader = Pick<Prisma.TransactionClient, 'node'>;

/** What a generic door is about to do to a node only its owner writes. The family puts it into its refusal. */
export type OwnerWrittenOp = 'create' | 'update' | 'delete' | 'move' | 'merge' | 'restore';

/**
 * What a generic door is about to do to a kept record, or at an address a record reserves. `core` names the
 * operation; the family words its refusal.
 */
export type KeptRecordOp =
  | 'create' | 'move' | 'delete' | 'merge' | 'extract' | 'extract-and-move'
  | 'edit-history' | 'delete-revision' | 'clear-history';

/** The nodes of a family that only the owner's own operation writes. */
export interface OwnerWrittenNodes {
  /** Whether this row is one. */
  is(row: { role: string | null | undefined } | null | undefined): boolean;
  /**
   * Judge a generic write of one node, from the row as it is (`null` for a create) and the requested change. In
   * `next`, an omitted field is left as it is. Throws the family's refusal when the write would produce such a node,
   * change one, or turn one into another node. `prior.role` is required, so a caller that did not read the role does
   * not type-check. Stands down for the owner's own write.
   */
  refuseWrite(
    prior: { role: string | null } | null | undefined,
    next: { nodeType?: string | null; role?: string | null },
    op: OwnerWrittenOp,
  ): void;
  /** {@link refuseWrite} for existing rows named by id, live or soft-deleted, with no change requested. */
  refuseAmong(db: NodeFamilyReader, nodeIds: string[], op: OwnerWrittenOp): Promise<void>;
  /**
   * A merge of two memories folds a source node onto the target's node at the same address. Throws the family's
   * refusal when such a fold would land on one of these nodes of the target.
   */
  refuseMergeOnto(db: NodeFamilyReader, sourceMemoryId: string, targetMemoryId: string): Promise<void>;
  /** Every row that is NOT one, as a filter that also admits a row with no role. For a copy to leave them out. */
  readonly outside: Prisma.NodeWhereInput;
  /** Whether the owner's own write is running in this call. Nothing a request carries can make it true. */
  ownerIsWriting(): boolean;
}

/** The nodes of a family that are records: they stay where they are, with their history. */
export interface KeptRecords {
  /** Whether `role` marks one. */
  is(role: string | null | undefined): boolean;
  /** The refusal for an operation that would take, move, merge or rewrite these records. `locs` name them. */
  refusal(op: KeptRecordOp, locs: string[]): Error;
  /** Throws {@link refusal} when any of the rows named by id, live or soft-deleted, is one. */
  refuseAmong(db: NodeFamilyReader, nodeIds: string[], op: KeptRecordOp): Promise<void>;
  /** Throws the family's refusal when `loc` is an address a record of `memoryId` reserves for the family's own door. */
  refusePlacingAt(db: NodeFamilyReader, memoryId: string, loc: string, op: KeptRecordOp): Promise<void>;
  /** Every row that is one, as a filter. */
  readonly where: Prisma.NodeWhereInput;
  /** Every row that is NOT one, as a filter that also admits a row with no role. For a copy to leave them out. */
  readonly outside: Prisma.NodeWhereInput;
}

/** A family of nodes a module above `core` owns, and what it claims at `core`'s generic node doors. */
export interface OwnedNodeFamily {
  /** The family's name, for the tests and the boundary report. A caller never sees it. */
  readonly name: string;
  readonly ownerWritten?: OwnerWrittenNodes;
  readonly keptRecords?: KeptRecords;
  /**
   * The fields a write supplies, as the family's row will store them, for a writer that compares before it writes:
   * where the database stores a fixed value for the family's rows whatever a write supplies, a value the row never
   * takes is no change. `currentRole` is the row's role before the write.
   */
  asStored?<T extends Record<string, unknown>>(supplied: T, currentRole: string | null | undefined): T;
  /**
   * `core`'s internal create (the `createNode` operation, which writes a new memory's root) states no door of a
   * module above. Throws the family's refusal when the node it is asked to write belongs to the family.
   */
  refuseInternalCreate?(node: { role?: string | null; nodeType?: string | null }): void;
  /**
   * Whether a node of the family, by its `role`, is read with its includes resolved and its variables left as
   * written: a direct read of it skips the render over data, as an `includes` read does, because the family's own
   * operation fills the variables and a read never does. Covers every node of the family, not only those
   * {@link OwnerWrittenNodes} claims. Answers at once; a read asks it for every node whose text has a template.
   */
  readsWithVariablesAsWritten?(role: string | null | undefined): boolean;
  /**
   * A node of the family as it was captured in an older spelling of its kind (a node revision written before the
   * family's node type or roles were renamed), brought forward to today's spelling: the node type and role a restore
   * writes. A capture already in today's spelling, and one that is not of the family, comes back as it is. Answers at
   * once; a restore asks it for the revision it writes back.
   */
  broughtForward?<T extends { nodeType?: string | null; role?: string | null }>(captured: T): T;
}

export interface CoreNeeds {
  beforeMemoryRemoved: (tx: Prisma.TransactionClient, removal: MemoryRemoval) => Promise<void>;
  /** Runs in the door's transaction, under the memory row's lock; the filler throws its own refusal or returns. */
  beforeMemoryReconfigured: (tx: Prisma.TransactionClient, reconfiguration: MemoryReconfiguration) => Promise<void>;
  /** The families the modules above own, in the order they are asked. Answers at once; called on every door. */
  ownedNodeFamilies: () => readonly OwnedNodeFamily[];
}

export const coreNeeds = defineNeeds<CoreNeeds>('core', {
  beforeMemoryRemoved: { required: true },
  beforeMemoryReconfigured: { required: true },
  ownedNodeFamilies: { required: true },
});
