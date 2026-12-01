/** Restore the migration's triggers after its fixture has removed them. */
export async function restoreEncryptedChunkTriggers(
  restore: () => Promise<void>,
  listTriggers: () => Promise<string[]>,
): Promise<void> {
  await restore();
  const found = await listTriggers();
  const missing = ['memory_encrypted_chunk_text', 'node_embedding_no_text_when_encrypted']
    .filter((name) => !found.includes(name));
  if (missing.length) throw new Error(`Trigger restoration missing: ${missing.join(', ')}`);
}
