/**
 * #6153: the access rules a server composed WITHOUT `platform` would provide to `core`'s memory gate (`core/needs.ts`,
 * "Who may read or write a memory"). It is not wired into the full server: `hooks.ts` fills the slot with `platform`'s
 * record and never imports this file. It exists so that the answer for a memory-only server is written down, typed
 * against the same record (a rule added to `MemoryAccessRules` does not compile here until it is stated), and
 * exercised by a test (`test/coreAccessRules6153.test.ts`, and `test/accessGateMemoryOnlyR3R6.test.ts`, which records
 * the decision table with these answers for the rules that are asked through the slot so far).
 *
 * Each answer follows from the rule's effect (the design of #6153, §2.6): a rule that WIDENS answers nothing (no
 * memory is managed, no row is a definition), so no caller gains a memory through it; a rule that NARROWS refuses (no
 * App holds a strict owner's row), so the arm it guards is closed. Nobody gains anything a full server would refuse.
 */
import type { MemoryAccessRules } from '../modules/core/needs.js';

export const MEMORY_ONLY_ACCESS_RULES: MemoryAccessRules = {
  definitionManagers: {
    kind: 'system-row',
    operation: ['write', 'read', 'record'],
    effect: 'widens',
    manages: async () => false,
    managed: async () => [],
    personOwnedDefinition: async () => false,
  },
  strictOwnerHold: {
    kind: 'strict-owner-row',
    operation: ['read', 'write'],
    effect: 'narrows',
    legacyRowHeld: async () => false,
    ownerHolds: async () => false,
    batch: async () => ({ legacyRowHeld: () => false, ownerHolds: () => false }),
  },
};

/** The slot's filler a memory-only composition would provide. */
export const memoryOnlyAccessRules = (): MemoryAccessRules => MEMORY_ONLY_ACCESS_RULES;
