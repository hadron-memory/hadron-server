/**
 * The node families a module above `core` owns, as the functions `core`'s generic node doors call (#6153; decision D3
 * of the design discussion `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`).
 *
 * `core`'s doors write any node. A module above can own a family of nodes those doors must treat differently, and
 * `core` may not know the family's words. So `core` states the three general claims a family can make (`../needs.ts`,
 * "Node families a module above owns", where the contract of each function is) and asks every registered family at
 * the place a claim applies. `platform` registers the boot-prompt family, the question family, the message family and the chat-root
 * family.
 *
 * | A node only its owner writes | A record that stays where it is |
 * |---|---|
 * | {@link assertGenericNodeWriteAllowed}, {@link assertNoOwnerWrittenNodes}, {@link assertNoMergeOntoOwnerWrittenNodes} | {@link assertNoKeptRecords}, {@link assertNoKeptRecordsAmong}, {@link assertNotPlacedAtReservedLoc} |
 * | {@link isOwnerWrittenNode}, {@link ownerIsWritingNode} | {@link isKeptRecordRole} |
 * | {@link notOwnerWrittenWhere} | {@link notKeptRecordWhere}, {@link keptRecordWhere} |
 *
 * A node whose `seq` a family orders: {@link assertGenericSeqWriteAllowed}.
 *
 * Beside the claims: {@link asStoredByFamily} (how a family's rows are stored),
 * {@link assertNotOwnedFamilyAtInternalCreate} (`core`'s internal create writes none of a family's nodes),
 * {@link isReadWithVariablesAsWritten} (a read resolves a family's includes and leaves its variables as written),
 * {@link broughtForwardByFamily} (a restore writes a capture in an older spelling of a family's kind as today's) and
 * {@link dataKeysNotFoldedOnto} (a merge's fold leaves out data keys a family names for its node).
 *
 * Every function reads `core`'s required slot `ownedNodeFamilies`. **With the slot empty each of them throws**
 * (`NeedsUnfilledError`; `NeedsNotComposedError` in a process that never loaded the composition): no answer is never
 * "no family claims this node". The families are asked in the order the filler lists them, and the first refusal is
 * the one the caller sees.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import {
  coreNeeds, type FoldTarget, type KeptRecordOp, type NodeFamilyReader, type OwnedNodeFamily, type OwnerWrittenOp,
  type SeqWriteOp,
} from '../needs.js';

const families = (): readonly OwnedNodeFamily[] => coreNeeds.use('ownedNodeFamilies')();

/**
 * Refuse a generic write that would produce a node only its owner writes, change one, or turn one into another
 * node. `prior` is the row as it is (`null` for a create); in `next` an omitted field is left as it is.
 *
 * @throws the refusal of the family that owns the node.
 */
export function assertGenericNodeWriteAllowed(
  prior: { role: string | null } | null | undefined,
  next: { nodeType?: string | null; role?: string | null },
  op: OwnerWrittenOp,
): void {
  for (const family of families()) family.ownerWritten?.refuseWrite(prior, next, op);
}

/**
 * {@link assertGenericNodeWriteAllowed} over existing rows named by id (a delete, a bulk write, an edge written on
 * its source): refuse when any is a node only its owner writes.
 */
export async function assertNoOwnerWrittenNodes(db: NodeFamilyReader, nodeIds: string[], op: OwnerWrittenOp): Promise<void> {
  for (const family of families()) await family.ownerWritten?.refuseAmong(db, nodeIds, op);
}

/**
 * Refuse, before a merge of two memories writes anything, when it would fold a source node onto a node of the target
 * that only its owner writes.
 */
export async function assertNoMergeOntoOwnerWrittenNodes(
  db: NodeFamilyReader, sourceMemoryId: string, targetMemoryId: string,
): Promise<void> {
  for (const family of families()) await family.ownerWritten?.refuseMergeOnto(db, sourceMemoryId, targetMemoryId);
}

/** Whether `row` is a node only its owner writes. For a bulk operation that skips such a row and counts it. */
export function isOwnerWrittenNode(row: { role: string | null | undefined } | null | undefined): boolean {
  return families().some((family) => family.ownerWritten?.is(row) === true);
}

/** Whether the owner of a family is writing its own node in this call. Nothing a request carries can make it true. */
export function ownerIsWritingNode(): boolean {
  return families().some((family) => family.ownerWritten?.ownerIsWriting() === true);
}

/**
 * The filters that leave every node only its owner writes out of a copy, one per family that has such nodes. Put
 * them under `AND`: each admits a row with no role.
 */
export function notOwnerWrittenWhere(): Prisma.NodeWhereInput[] {
  return families().flatMap((family) => (family.ownerWritten ? [family.ownerWritten.outside] : []));
}

/** Whether `role` marks a kept record of any family. */
export function isKeptRecordRole(role: string | null | undefined): boolean {
  return families().some((family) => family.keptRecords?.is(role) === true);
}

/**
 * Refuse an operation on rows the caller has read when any of them is a kept record. The refusal names the records
 * of the first family that has one among them.
 *
 * @throws the refusal of the family that keeps the record.
 */
export function assertNoKeptRecords(rows: ReadonlyArray<{ role: string | null; loc: string }>, op: KeptRecordOp): void {
  for (const family of families()) {
    const kept = family.keptRecords;
    if (!kept) continue;
    const records = rows.filter((row) => kept.is(row.role));
    if (records.length > 0) throw kept.refusal(op, records.map((row) => row.loc));
  }
}

/** {@link assertNoKeptRecords} over rows named by id, live or soft-deleted (a tombstone of a record is still history). */
export async function assertNoKeptRecordsAmong(db: NodeFamilyReader, nodeIds: string[], op: KeptRecordOp): Promise<void> {
  for (const family of families()) await family.keptRecords?.refuseAmong(db, nodeIds, op);
}

/** Refuse placing a node at an address a kept record of `memoryId` reserves for its family's own door. */
export async function assertNotPlacedAtReservedLoc(
  db: NodeFamilyReader, memoryId: string, loc: string, op: KeptRecordOp,
): Promise<void> {
  for (const family of families()) await family.keptRecords?.refusePlacingAt(db, memoryId, loc, op);
}

/** The filters that leave every kept record out of a copy, one per family that keeps records. Put them under `AND`. */
export function notKeptRecordWhere(): Prisma.NodeWhereInput[] {
  return families().flatMap((family) => (family.keptRecords ? [family.keptRecords.outside] : []));
}

/** The filters that match a kept record, one per family that keeps records. */
export function keptRecordWhere(): Prisma.NodeWhereInput[] {
  return families().flatMap((family) => (family.keptRecords ? [family.keptRecords.where] : []));
}

/**
 * Refuse a generic write that would set or change the `seq` of a node whose `seq` a family orders, or give one a
 * `seq`. `prior` is the row at the target address (a soft-deleted row included); `nextType` is the node type the write
 * names (undefined keeps the row's); `seq` is the `seq` it names (undefined: not named).
 *
 * @throws the refusal of the family that orders the node.
 */
export function assertGenericSeqWriteAllowed(
  prior: { nodeType?: string | null; seq?: number | null } | null | undefined,
  nextType: string | null | undefined,
  seq: number | null | undefined,
  op: SeqWriteOp,
): void {
  for (const family of families()) family.orderedBySeq?.refuseSeqWrite(prior, nextType, seq, op);
}

/**
 * The fields a write supplies, as the row will store them, for a writer that compares before it writes. Each family
 * that stores a fixed value for its rows says so in turn; a field no family fixes comes back as supplied.
 */
export function asStoredByFamily<T extends Record<string, unknown>>(supplied: T, currentRole: string | null | undefined): T {
  let stored = supplied;
  for (const family of families()) if (family.asStored) stored = family.asStored(stored, currentRole);
  return stored;
}

/** Refuse `core`'s internal create when the node it is asked to write belongs to a family a module above owns. */
export function assertNotOwnedFamilyAtInternalCreate(node: { role?: string | null; nodeType?: string | null }): void {
  for (const family of families()) family.refuseInternalCreate?.(node);
}

/**
 * Whether a node with `role` is read with its includes resolved and its variables left as written: true when any
 * family says so of it. A direct read of such a node skips the render over data (the content resolver).
 */
export function isReadWithVariablesAsWritten(role: string | null | undefined): boolean {
  return families().some((family) => family.readsWithVariablesAsWritten?.(role) === true);
}

/**
 * The node type and role a restore writes for a node captured in an older spelling of its kind. Each family that
 * renamed its kind brings the capture forward in turn; a capture no family claims comes back as it is.
 */
export function broughtForwardByFamily<T extends { nodeType?: string | null; role?: string | null }>(captured: T): T {
  let current = captured;
  for (const family of families()) if (family.broughtForward) current = family.broughtForward(current);
  return current;
}

/**
 * The keys of a source node's `data` that a merge's fold onto `target` leaves out: every key any family names for its
 * node, in the order the families are asked. Empty when no family claims the target.
 */
export function dataKeysNotFoldedOnto(target: FoldTarget): string[] {
  return families().flatMap((family) => family.dataNotFoldedOnto?.(target) ?? []);
}
