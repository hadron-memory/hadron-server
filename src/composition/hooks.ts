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
 * lower module declares slots, and this file fills them. `auth`'s register is the first; the hook files above
 * predate it and keep their own form.
 *
 * | Slot of `auth` (`needs.ts`) | Filled by |
 * |---|---|
 * | `refuseReservedHandle` | `platform` (the team tag prefix) |
 * | `organizationsOnceNamed` | `core` (the alias map) |
 *
 * Importing this module registers them. `registerOwnerRootHooks` is exported for a test that cleared them.
 */
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../modules/auth/lib/hooks/ownerRoot.js';
import { platformOwnerRootRenamed, platformUsersMerged } from '../modules/platform/lib/ownerRootHandlers.js';
import { registerBeforeNodesMintedHandler } from '../modules/core/lib/hooks/nodeMint.js';
import { specsBeforeNodesMinted } from '../modules/specs/api/graphql/schema/resolvers.specCorpus.js';
import { authNeeds } from '../modules/auth/needs.js';
import { markNeedsComposed } from '../shared/lib/needs.js';
import { refuseReservedTeamHandle } from '../modules/platform/lib/teamTagSnapshot.js';
import { organizationsOnceNamed } from '../modules/core/lib/urnAlias.js';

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

/** `auth`'s two slots (`auth/needs.ts`): what `auth` asks of the modules above it. */
export function provideAuthNeeds(): void {
  authNeeds.provide('refuseReservedHandle', 'platform', refuseReservedTeamHandle);
  authNeeds.provide('organizationsOnceNamed', 'core', organizationsOnceNamed);
}

provideAuthNeeds();

// Every register is filled: from here on a slot may be read (`shared/lib/needs.ts`). A process that never gets here
// and reads a slot is refused, so an optional slot's default is never the answer of a script that forgot this file.
markNeedsComposed();
