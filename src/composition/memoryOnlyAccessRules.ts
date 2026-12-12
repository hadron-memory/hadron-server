/**
 * #6153: the access rules a server composed WITHOUT `platform` would provide to `core`'s memory gate (`core/needs.ts`,
 * "Who may read or write a memory"). It is not wired into the full server: `hooks.ts` fills the slot with `platform`'s
 * record and never imports this file. It exists so that the answer for a memory-only server is written down, typed
 * against the same record (a rule added to `MemoryAccessRules` does not compile here until it is stated), and
 * exercised by a test (`test/coreAccessRules6153.test.ts`, and `test/accessGateMemoryOnly6153.test.ts`, which records
 * the decision table with these answers for the rules that are asked through the slot so far).
 *
 * Each answer follows from the rule's effect (the design of #6153, §2.6): a rule that WIDENS answers nothing (no
 * memory is managed, no row is a definition), so no caller gains a memory through it; a rule that NARROWS refuses (no
 * App holds a strict owner's row), so the arm it guards is closed; a rule that REPLACES answers that nobody may do
 * what it is asked for (no caller reads, writes or deletes an installed row, and no set names one). The one fence
 * takes no lock. Nobody gains anything a full server would refuse.
 *
 * What these answers do NOT close, because the gate does not ask the record for it yet: who opens an installed row's
 * RECORD (the record gate, `canReadMemoryRecord`, still calls `platform`), and what the access audit behind
 * `Query.effectiveAccess` reports (`platform`'s own computation, not the gate). The partial decision table shows both
 * (`gRec` and `eA` on `install:app1`), so with this record alone an installed row is not yet closed to everyone.
 * The record gate is planned to ask the register in a later slice of #6153 (the rule for a system row's record, R7 of
 * the design, slice S6). The audit is `platform`'s own file, so a server composed without `platform` does not carry it.
 * Until that slice this record alone is not the final answer for a memory-only server.
 */
import type { InstalledRowAudience, MemoryAccessRules } from '../modules/core/needs.js';

const NO_AUDIENCE: InstalledRowAudience = Object.freeze({ read: false, write: false, delete: false });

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
  // The owner's ruling for a server without Apps (2026-12-11, option A: every App rule answers nothing): for what this
  // rule is asked, an installed row is closed to everyone, platform administrators included. Nobody reads, writes or
  // deletes one, and no set names one. (Its record is not this rule's to answer yet: see the header.)
  installedRow: {
    kind: 'installed-row',
    operation: ['read', 'write', 'delete', 'list'],
    effect: 'replaces',
    audience: async () => NO_AUDIENCE,
    fencedAudience: async () => NO_AUDIENCE,
    readable: async () => [],
    listable: async () => [],
  },
  // No module above holds an authority a write must wait for: no lock, no anchor.
  writeAuthorityLocks: {
    first: async () => {},
    allFirst: async () => {},
    anchors: async () => [],
  },
};

/** The slot's filler a memory-only composition would provide. */
export const memoryOnlyAccessRules = (): MemoryAccessRules => MEMORY_ONLY_ACCESS_RULES;
