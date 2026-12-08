/**
 * `core`'s three guard moments, as the functions its own code and the modules above call (#6153).
 *
 * A node or a memory is about to go; a module above `core` may protect it. `core` asks through its register
 * (`../needs.ts`, which states the contract and the locks) and raises what a filler answers. Every function here
 * runs inside the caller's transaction, before the write, and opens or commits none.
 *
 * Each of the first two moments has a refusing form and a returning one: most operations refuse when a node is
 * protected, and the Git sync leaves the protected rows out and reports them.
 *
 * | Moment | Refuses | Returns the protected nodes |
 * |---|---|---|
 * | before nodes leave a memory | {@link assertNodesMayLeaveMemory} | {@link lockProtectedNodesIn} |
 * | before a node's tags or role change | {@link assertNodeMarksMayChange} | {@link lockProtectedNodeMarks} |
 * | before a memory is removed | {@link assertMemoryMayBeRemoved}, its cascade form {@link assertMemoriesMayBeRemoved} and its unlocked preflight {@link preflightMemoryMayBeRemoved} | |
 *
 * With no filler every one of them does nothing and takes no lock.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { coreNeeds, type MemoryRemovalDb, type NodeMarkerChange, type ProtectedNode } from '../needs.js';

/** The nodes of several answers, each once, in the order the fillers named them. */
function joined(answers: ReadonlyArray<readonly ProtectedNode[]>): ProtectedNode[] {
  if (answers.length === 1) return [...answers[0]];
  const byId = new Map<string, ProtectedNode>();
  for (const nodes of answers) for (const node of nodes) if (!byId.has(node.id)) byId.set(node.id, node);
  return [...byId.values()];
}

/**
 * Lock the given node rows as the fillers do, then return the ones a module above protects from leaving
 * `memoryId`. Run inside the removal's transaction, before the write; the locks are held to commit, so the answer
 * stays true through the removal.
 *
 * `nodeIds` must all belong to `memoryId`, and be the COMPLETE set of rows the operation takes from it (subtree
 * descendants and, for a hard delete, tombstones), read after any address or subtree lock the caller takes, so no
 * row can join the scope afterwards.
 *
 * Most callers want {@link assertNodesMayLeaveMemory}, which refuses. Use this only where the operation does
 * something else with the answer: the Git sync refuses a move onto a protected occupant and never parks one, and
 * its repo-wins prune, which removes protected rows too (#6210, QDW), reads it with `readOnly` to log them.
 *
 * `readOnly` is for a PLAN of the removal (`planNodeMove`), which runs in a read-only transaction where a row lock
 * is an error (SQLSTATE 25006): the same answer with no lock taken. Nothing holds it; the real operation locks and
 * asks again.
 */
export async function lockProtectedNodesIn(
  tx: Prisma.TransactionClient,
  memoryId: string,
  nodeIds: readonly string[],
  opts: { readOnly?: boolean } = {},
): Promise<ProtectedNode[]> {
  const answers: ProtectedNode[][] = [];
  for (const filler of coreNeeds.each('beforeNodesLeaveMemory')) {
    answers.push((await filler(tx, { memoryId, nodeIds, readOnly: opts.readOnly === true })).nodes);
  }
  return joined(answers);
}

/**
 * Refuse if taking the given node rows from `memoryId` would take a node a module above protects. `op` names the
 * operation in the refusal ("delete", "move out of its corpus"). See {@link lockProtectedNodesIn} for the scope
 * contract and `readOnly`.
 *
 * @throws the first filler's refusal whose answer names a node.
 */
export async function assertNodesMayLeaveMemory(
  tx: Prisma.TransactionClient,
  memoryId: string,
  nodeIds: readonly string[],
  op: string,
  opts: { readOnly?: boolean } = {},
): Promise<void> {
  for (const filler of coreNeeds.each('beforeNodesLeaveMemory')) {
    const answer = await filler(tx, { memoryId, nodeIds, readOnly: opts.readOnly === true });
    if (answer.nodes.length > 0) throw answer.refusal(op);
  }
}

/**
 * Lock the given node rows as the fillers do, then return the ones whose proposed `tags` or `role` a module above
 * protects against (a minted spec may not lose its spec mark). Run inside the update's transaction, before it.
 *
 * Most callers want {@link assertNodeMarksMayChange}, which refuses. Use this only where the write KEEPS the
 * stored mark instead (the Git sync).
 */
export async function lockProtectedNodeMarks(
  tx: Prisma.TransactionClient,
  memoryId: string,
  changes: readonly NodeMarkerChange[],
): Promise<ProtectedNode[]> {
  const answers: ProtectedNode[][] = [];
  for (const filler of coreNeeds.each('beforeNodeMarksChange')) {
    answers.push((await filler(tx, { memoryId, changes })).nodes);
  }
  return joined(answers);
}

/**
 * Refuse a write whose `tags` or `role` a module above protects against. `op` names the operation in the refusal.
 *
 * @throws the first filler's refusal whose answer names a node.
 */
export async function assertNodeMarksMayChange(
  tx: Prisma.TransactionClient,
  memoryId: string,
  changes: readonly NodeMarkerChange[],
  op: string,
): Promise<void> {
  for (const filler of coreNeeds.each('beforeNodeMarksChange')) {
    const answer = await filler(tx, { memoryId, changes });
    if (answer.nodes.length > 0) throw answer.refusal(op);
  }
}

/** The refusals the third moment raised. Held weakly: a refusal is an error object the caller drops. */
const memoryRemovalRefusals = new WeakSet<object>();

/**
 * Whether `error` is a refusal of the third moment: a module above answered that the memory may not be removed.
 * It is how a caller above `core` tells "this memory is held" from a fault without naming another module's
 * refusal code. The mark is on the error object itself and changes nothing a client sees.
 */
export function isMemoryRemovalRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && memoryRemovalRefusals.has(error);
}

async function askBeforeMemoryRemoved(
  db: MemoryRemovalDb,
  memoryId: string,
  op: string,
  opts: { includeTombstones: boolean; remedy?: string },
  locked: boolean,
): Promise<void> {
  for (const filler of coreNeeds.each('beforeMemoryRemoved')) {
    const refusal = await filler(db, {
      memoryId, op, includeTombstones: opts.includeTombstones, remedy: opts.remedy, locked,
    });
    if (refusal) {
      memoryRemovalRefusals.add(refusal);
      throw refusal;
    }
  }
}

/**
 * Refuse the removal of a memory a module above holds (a memory that contains a question; a minted corpus that
 * still holds a spec), whether it is removed directly or by its owner's cascade. Run inside the removal's
 * transaction.
 *
 * **The caller takes the memory row `FOR UPDATE` first.** That lock conflicts with the FK `KEY SHARE` every node
 * insert or move-in takes and with the `FOR SHARE` a filler of the other two moments takes, so nothing a filler
 * looks for can appear between its scan and the removal. Node rows are not locked: a whole memory can be large,
 * and the memory lock is what excludes new rows.
 *
 * `includeTombstones` for a hard removal, which erases tombstones too.
 *
 * @throws the first filler's refusal, marked for {@link isMemoryRemovalRefusal}.
 */
export function assertMemoryMayBeRemoved(
  tx: Prisma.TransactionClient,
  memoryId: string,
  op: string,
  opts: { includeTombstones: boolean; remedy?: string },
): Promise<void> {
  return askBeforeMemoryRemoved(tx, memoryId, op, opts, true);
}

/**
 * The fail-fast form of {@link assertMemoryMayBeRemoved}, for before a paged operation begins. UNLOCKED, and `db`
 * may be a plain client: never the authoritative check, because the operation can outlive it. A filler may leave
 * its question to the locked form, which the operation still asks under its own locks.
 */
export function preflightMemoryMayBeRemoved(
  db: MemoryRemovalDb,
  memoryId: string,
  op: string,
  opts: { includeTombstones: boolean },
): Promise<void> {
  return askBeforeMemoryRemoved(db, memoryId, op, opts, false);
}

/**
 * Refuse a PARENT hard delete whose FK cascade would erase a memory a module above holds: an App reclaim
 * (`Memory.appId` cascades), an account erasure, and anything else that deletes the owner of a set of memories.
 * Run in the same transaction as the parent delete.
 *
 * Locks each doomed memory row `FOR UPDATE` (the strength the cascade itself takes) in id order, the global
 * multi-row order, before asking about it.
 */
export async function assertMemoriesMayBeRemoved(
  tx: Prisma.TransactionClient,
  memoryIds: readonly string[],
  op: string,
  remedy?: string,
): Promise<void> {
  for (const id of [...new Set(memoryIds)].sort()) {
    await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
    await assertMemoryMayBeRemoved(tx, id, op, { includeTombstones: true, remedy });
  }
}
