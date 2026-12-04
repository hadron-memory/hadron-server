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

const handlers = () => import('../../modules/platform/lib/ownerRootHandlers.js');

registerOwnerRootRenamedHandler('platform', async (tx, fact) => (await handlers()).platformOwnerRootRenamed(tx, fact));
registerUsersMergedHandler('platform', async (tx, fact) => (await handlers()).platformUsersMerged(tx, fact));
