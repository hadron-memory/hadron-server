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
import { authNeeds } from '../../modules/auth/needs.js';
import { markNeedsComposed } from '../../shared/lib/needs.js';
import { refuseReservedTeamHandle } from '../../modules/platform/lib/teamTagSnapshot.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';

const handlers = () => import('../../modules/platform/lib/ownerRootHandlers.js');

registerOwnerRootRenamedHandler('platform', async (tx, fact) => (await handlers()).platformOwnerRootRenamed(tx, fact));
registerUsersMergedHandler('platform', async (tx, fact) => (await handlers()).platformUsersMerged(tx, fact));

// What `cleanDb` asks of the modules above `shared` (`shared/test/cleanupSteps.ts`), a register only this file fills.
// Each filler is a loader that `shared/test/helpers.ts` calls when it is loaded, so a step acts on the module instance
// a static import in that file would have bound, and a test's `vi.mock` of either module still applies.
testCleanupNeeds.provide('writesToFinish', 'analytics', async () => (await import('../../modules/analytics/lib/usageRecorder.js')).drainNodeUsage);
testCleanupNeeds.provide('stateToForget', 'billing', async () => (await import('../../modules/billing/lib/metering/priceCache.js')).clearPriceCache);

// `auth`'s two slots (`auth/needs.ts`), under the composition's names. The alias lookup loads `core` when it is first
// called, like the handlers above: tests mock `core/lib/urnAlias.js`. The handle check is synchronous, so it cannot
// load its module on the call; `platform/lib/teamTagSnapshot.ts` imports only `graphql` and the mention token, and no
// test mocks either.
const aliases = () => import('../../modules/core/lib/urnAlias.js');

authNeeds.provide('refuseReservedHandle', 'platform', refuseReservedTeamHandle);
authNeeds.provide('organizationsOnceNamed', 'core', async (db, lookupUrn, findLive) => (await aliases()).organizationsOnceNamed(db, lookupUrn, findLive));

// The setup stands in for the composition, so it also says the registers are filled (`shared/lib/needs.ts`).
markNeedsComposed();
