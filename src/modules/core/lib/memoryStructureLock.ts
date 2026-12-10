import type { Prisma } from '../../../generated/prisma/index.js';

/**
 * The memory-level advisory lock: one transaction-scoped key per memory, taken
 * before any loc or row lock. A door takes it while it changes what a memory
 * holds or where (deleting, merging, cloning, moving, restoring, writing edges
 * or governed signals), and a reader takes it to keep that state still while it
 * decides. A module above takes it for its own reasons; the first was Channel
 * creation, which shares it with `deleteMemory` so "is this memory live?" and
 * "does this memory host a Channel?" cannot be answered on both sides at once
 * (Copilot on PR #1165, round 2). The one-argument form keys a different space
 * from the (memory, loc) pairs the subtree locks use, so it never contends with
 * them.
 *
 * The key text `channel-host:<memory id>` is kept on purpose: it is the lock's
 * identity, and two server versions running side by side during a deploy must
 * contend on the same key.
 */
export async function lockMemoryStructure(tx: Prisma.TransactionClient, memoryId: string): Promise<void> {
  await lockMemoryStructures(tx, [memoryId]);
}

/**
 * The same lock on a set of memories, acquired completely before any loc or
 * row lock. Order the resolved signed PostgreSQL keys, not memory IDs: hash
 * collisions can invert ID order (#1213). Each memory keeps the one-argument
 * key of `lockMemoryStructure`.
 */
export async function lockMemoryStructures(
  tx: Prisma.TransactionClient,
  memoryIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(memoryIds)];
  if (ids.length === 0) return;
  if (ids.length === 1) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'channel-host:' + ids[0]}))`;
    return;
  }
  const rows = await tx.$queryRaw<Array<{ key: number }>>`
    SELECT hashtext('channel-host:' || m.id) AS key
    FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS m(id)
  `;
  const keys = [...new Set(rows.map((row) => row.key))].sort((a, b) => a - b);
  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key}::bigint)`;
  }
}
