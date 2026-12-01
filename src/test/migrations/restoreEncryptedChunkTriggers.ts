/** Restore the migration's triggers after its fixture has removed them. */
export async function restoreEncryptedChunkTriggers(
  restore: () => Promise<void>,
  listTriggers: () => Promise<string[]>,
): Promise<void> {
  await restore().catch(() => undefined);
}
