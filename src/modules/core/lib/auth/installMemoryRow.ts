/**
 * Whether a `memories` row is an install memory (#6153: moved down from `platform/lib/auth/installMemory.ts`). It reads only
 * two of `core`'s own columns (`class`, `is_install_memory`), so the discriminator is `core`'s, and `core`'s gates ask it
 * without importing `platform`.
 */

/** True for a row that IS an install memory (the discriminator every gate branches on). */
export function isInstallMemoryRow(row: { class: string; isInstallMemory: boolean }): boolean {
  // `isInstallMemory`, NOT `installOfAgentId`: the Agent link is NULLed when the Agent is erased with
  // its owner's account (R94 C, a detached install), and a detached row must still be gated as one.
  // REQUIRED, never optional: an omitted field would read as "not an install memory" and fail OPEN.
  return row.class === 'system' && row.isInstallMemory === true;
}
