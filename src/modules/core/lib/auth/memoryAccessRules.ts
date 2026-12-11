/**
 * #6153: the one reader of `core`'s register of memory access rules (`core/needs.ts`, "Who may read or write a memory").
 * The gate reads it at the place it asks a rule, never earlier, so a gate call that asks no rule reads nothing. The slot
 * is required: with nothing filling it the read throws `NeedsUnfilledError`, and in a process that never loaded the
 * composition `NeedsNotComposedError`.
 */
import { coreNeeds, type MemoryAccessRules } from '../../needs.js';

export function memoryAccessRules(): MemoryAccessRules {
  return coreNeeds.use('memoryAccessRules')();
}
