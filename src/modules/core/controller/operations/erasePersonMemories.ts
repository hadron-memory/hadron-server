/**
 * `core`'s part of erasing a person (#6153, `auth` slice D): the statements of `auth`'s account deletion
 * (`auth/controller/operations/deleteUser.ts`) that read and write `core`'s tables, moved here unchanged. `auth` owns
 * the transaction and its order (`auth/needs.ts`, "Deleting an owner"); `platform`'s fillers call these at the places
 * the statements had, between its own.
 *
 * Every function runs in the caller's SERIALIZABLE transaction and has no effect outside the database.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { collectAssetKeysForMemories, type CollectedAssetKeys } from '../../lib/asset/purge.js';
import { assertMemoriesMayBeRemoved } from '../../lib/memoryRemoval.js';

/** Another person's personal or private memory: deleting an account never erases it, wherever it sits (DX-C). */
const foreignStrictOwner = (userId: string): Prisma.MemoryWhereInput => ({
  class: { in: ['personal', 'private'] }, userId: { not: userId },
});

/**
 * `auth`'s slot `beforePersonMemoriesErased`: check question containment for every memory the cascades erase, the
 * same set as the asset-key pass below; foreign strict-owner holdings stay.
 */
export async function assertPersonMemoriesMayBeErased(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const erasedMemories = await tx.memory.findMany({
    where: { OR: [{ app: { ownerUserId: userId } }, { userId }, { ownerUserId: userId }], NOT: foreignStrictOwner(userId) },
    select: { id: true },
  });
  await assertMemoriesMayBeRemoved(
    tx,
    erasedMemories.map((m) => m.id),
    'erase the account that owns it; the corpus holding',
  );
}

/**
 * The object-store keys of every asset about to be cascaded away, collected BEFORE anything is deleted. A storage key
 * exists ONLY on its Asset row, so once any cascade fires the bytes are unreachable forever: no reverse index, and
 * for encrypted memories no way to recover the plaintext key at all.
 *
 * This must precede the App delete, not just the Memory delete: `Memory.app` is onDelete: Cascade, so
 * `tx.app.deleteMany` silently takes every app-scoped memory and its assets with it. Collecting after that point
 * missed them entirely (PR #888 review, Codex P1).
 *
 * Both doomed sets, excluding foreign strict-owner holdings:
 *   - app-scoped: Memory.appId in the person's owned Apps
 *   - user-owned: Memory.userId (personal/private, spec 034) or Memory.ownerUserId (tenant memories, spec 047)
 * The keys are purged from the object store after the transaction commits.
 */
export async function collectPersonMemoryAssetKeys(tx: Prisma.TransactionClient, userId: string): Promise<CollectedAssetKeys> {
  const doomedMemories = await tx.memory.findMany({
    where: {
      NOT: foreignStrictOwner(userId),
      OR: [
        { app: { ownerUserId: userId } },
        { userId },
        { ownerUserId: userId },
      ],
    },
    select: { id: true },
  });
  return collectAssetKeysForMemories(
    tx as unknown as PrismaClient,
    doomedMemories.map((m) => m.id),
  );
}

/**
 * Personal/private memories (Memory.userId, strict owner; spec 034 free-standing rows included) AND user-owned tenant
 * memories (spec 047 Memory.ownerUserId). The memory cascade removes nodes, edges, embeddings, revisions, assets,
 * subscriptions, licenses, log entries, shares and members of these memories. Their asset keys were collected
 * before any cascade fired ({@link collectPersonMemoryAssetKeys}).
 */
export async function erasePersonMemories(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.memory.deleteMany({
    where: { OR: [{ userId }, { ownerUserId: userId }], NOT: foreignStrictOwner(userId) },
  });
}

/**
 * Shares RECEIVED and shares GRANTED (grantor-of) by the person on memories that survive (shares on erased memories
 * already cascaded), and the person's memberships of memories.
 */
export async function erasePersonMemoryLinks(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.memoryShare.deleteMany({
    where: { OR: [{ granteeId: userId }, { grantorId: userId }] },
  });
  await tx.memoryMember.deleteMany({ where: { userId } });
}

/**
 * #1325 part (c): the person's own config templates (their rules cascade). The FK is ON DELETE CASCADE, but the User
 * row is only SOFT-deleted, so it never fires; App-owned templates already go with the App.
 */
export async function erasePersonConfigTemplates(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.memoryConfigTemplate.deleteMany({ where: { ownerUserId: userId } });
}
