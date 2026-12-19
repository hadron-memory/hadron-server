/**
 * The parents a write adds above the node it writes, at `core`'s writer: the ask (#6153).
 *
 * A write that adds a chatbot Agent's conversation, stage or prompt node also adds the empty container parents above it
 * (#5390). Which parents, and where, is the chatbot side's, so the writer asks `core`'s optional slot `containerParents`
 * (`../needs.ts`, "Which parents a write adds above the node it writes", where the filler's contract is); `chatbot`
 * fills it. With nothing filling it, the stated default adds no parent (Holger, 2026-12-14, turn 207: "yes").
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { coreNeeds } from '../needs.js';

/**
 * The parents a write of nodes at `locs` must add in `memoryId`, shallowest first. Read-only. Ask it under the ancestor
 * keys, before the owner-limit check, so the count includes them.
 */
export async function missingContainerParents(tx: Prisma.TransactionClient, memoryId: string, locs: readonly string[]): Promise<string[]> {
  return coreNeeds.use('containerParents')().missing(tx, memoryId, locs);
}

/** Adds the parents {@link missingContainerParents} answered; nothing when it answered none. */
export async function createContainerParents(tx: Prisma.TransactionClient, memoryId: string, locs: readonly string[], createdBy: string | null): Promise<void> {
  if (locs.length === 0) return;
  await coreNeeds.use('containerParents')().create(tx, memoryId, locs, createdBy);
}

/**
 * The retrofit of one Agent system memory (#5390 Wanted 3; #6885): the container parents its live nodes lack, added and
 * returned. Nothing when no module fills the slot. The caller holds the memory row lock and has re-judged the memory.
 */
export async function seedContainerParents(tx: Prisma.TransactionClient, memoryId: string, createdBy: string | null): Promise<string[]> {
  return coreNeeds.use('containerParents')().seed(tx, memoryId, createdBy);
}
