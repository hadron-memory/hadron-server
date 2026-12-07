/**
 * Vitest setup: register the hooks between modules, as the composition does for a running server (#6153).
 *
 * A test may call an `auth` door directly (`orgMutations.updateMyProfile`, `mergeUsers`) without loading the
 * composition's resolver map, and such a door refuses a rename or a merge when no handler is registered. This file
 * gives every test file the handlers a server has, under the names the composition uses (`src/composition/hooks.ts`).
 *
 * **The handlers here load their module when they are first called, never when this file is imported.** A module a
 * setup file imports is evaluated before the test file's `vi.mock` calls take effect, so a test that mocks something
 * the cascade imports (the alias writer in `core/lib/urnAlias.js`, for one) would silently get the real one. A test
 * that loads the composition's resolver map replaces these with the composition's own, in its own module graph.
 *
 * A test of the hook itself clears the handlers (`clearOwnerRootHandlers`) and registers what it needs.
 */
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../../modules/auth/lib/hooks/ownerRoot.js';
import { coreNeeds } from '../../modules/core/needs.js';

const handlers = () => import('../../modules/platform/lib/ownerRootHandlers.js');

registerOwnerRootRenamedHandler('platform', async (tx, fact) => (await handlers()).platformOwnerRootRenamed(tx, fact));
registerUsersMergedHandler('platform', async (tx, fact) => (await handlers()).platformUsersMerged(tx, fact));

// `core`'s three guard moments (`core/needs.ts`), in the composition's order and under its names, loaded as lazily
// as the handlers above: a test that mocks the minted-spec guard or the question check still gets its mock.
const specsGuard = () => import('../../modules/specs/lib/mintedSpecPermanence.js');
const questions = () => import('../../modules/platform/lib/questions/index.js');

coreNeeds.provide('beforeNodesLeaveMemory', 'specs', async (tx, leaving) => (await specsGuard()).specsBeforeNodesLeaveMemory(tx, leaving));
coreNeeds.provide('beforeNodeMarksChange', 'specs', async (tx, changing) => (await specsGuard()).specsBeforeNodeMarksChange(tx, changing));
coreNeeds.provide('beforeMemoryRemoved', 'platform', async (db, removal) => (await questions()).platformBeforeMemoryRemoved(db, removal));
coreNeeds.provide('beforeMemoryRemoved', 'specs', async (db, removal) => (await specsGuard()).specsBeforeMemoryRemoved(db, removal));
