/**
 * The in-transaction hooks between modules, registered in one place (#6153).
 *
 * A hook lets a lower module run a higher module's writes inside its own transaction without importing it. The
 * ruling (Q4 of #6153, Holger 2026-12-04) admits one only where the other side can refuse the act or the caller
 * reads the result back; every other write into another module is an outbox row with a sweep. Each hook is listed
 * here by name, and a module cannot be deployed apart from another while a hook joins them.
 *
 * | Hook | Declared by | Handlers, in run order |
 * |---|---|---|
 * | `ownerRootRenamed` | `auth` (`lib/hooks/ownerRoot.ts`) | `platform` |
 * | `usersMerged` | `auth` (`lib/hooks/ownerRoot.ts`) | `platform` |
 * | `beforeNodesMinted` | `core` (`lib/hooks/nodeMint.ts`) | `specs` |
 *
 * The same holds for a module's typed register (`needs.ts`, decision D2 of the design discussion of #6153): the
 * lower module declares slots, and this file fills them. `core`'s register is the first; the two hook files above
 * predate it and keep their own form.
 *
 * | Slot of `core` (`needs.ts`) | Fillers, in run order |
 * |---|---|
 * | `beforeNodesLeaveMemory` | `specs` |
 * | `beforeNodeMarksChange` | `specs` |
 * | `beforeMemoryRemoved` | `platform` (a memory that holds a question), then `specs` (a minted corpus) |
 *
 * Importing this module registers them. `registerOwnerRootHooks` is exported for a test that cleared them.
 */
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../modules/auth/lib/hooks/ownerRoot.js';
import { platformOwnerRootRenamed, platformUsersMerged } from '../modules/platform/lib/ownerRootHandlers.js';
import { registerBeforeNodesMintedHandler } from '../modules/core/lib/hooks/nodeMint.js';
import { specsBeforeNodesMinted } from '../modules/specs/api/graphql/schema/resolvers.specCorpus.js';
import { coreNeeds } from '../modules/core/needs.js';
import { platformBeforeMemoryRemoved } from '../modules/platform/lib/questions/index.js';
import {
  specsBeforeMemoryRemoved, specsBeforeNodeMarksChange, specsBeforeNodesLeaveMemory,
} from '../modules/specs/lib/mintedSpecPermanence.js';

export function registerOwnerRootHooks(): void {
  registerOwnerRootRenamedHandler('platform', platformOwnerRootRenamed);
  registerUsersMergedHandler('platform', platformUsersMerged);
}

registerOwnerRootHooks();

/** `core`'s mint asks the modules above before it mints (`specs`: the reference scan, the lint, the open questions). */
export function registerNodeMintHooks(): void {
  registerBeforeNodesMintedHandler('specs', specsBeforeNodesMinted);
}

registerNodeMintHooks();

/**
 * `core`'s three guard moments (`core/needs.ts`). The order of `beforeMemoryRemoved` is part of the behaviour: the
 * question refusal comes before the minted-corpus one.
 */
export function provideCoreNeeds(): void {
  coreNeeds.provide('beforeNodesLeaveMemory', 'specs', specsBeforeNodesLeaveMemory);
  coreNeeds.provide('beforeNodeMarksChange', 'specs', specsBeforeNodeMarksChange);
  coreNeeds.provide('beforeMemoryRemoved', 'platform', platformBeforeMemoryRemoved);
  coreNeeds.provide('beforeMemoryRemoved', 'specs', specsBeforeMemoryRemoved);
}

provideCoreNeeds();
