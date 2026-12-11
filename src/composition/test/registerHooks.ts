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
import { beforeAll } from 'vitest';
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../../modules/auth/lib/hooks/ownerRoot.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds, type CoreNeeds, type OwnedNodeFamily } from '../../modules/core/needs.js';
import { markNeedsComposed, type SlotFunction } from '../../shared/lib/needs.js';
import { refuseReservedTeamHandle } from '../../modules/platform/lib/teamTagSnapshot.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { authoredNodeFields } from '../../modules/core/lib/nodeTrackedFields.js';
import { workerReferenceError } from '../../modules/platform/lib/workerReferenceError.js';
import { platformUrnKindList } from '../../modules/platform/lib/urnKinds.js';
import { projUrnKindList } from '../../modules/proj/lib/urnKinds.js';
import { platformAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';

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

// `auth`'s slots for deleting an owner, under the composition's names. Loaded on the call: tests mock what these
// files import (the tool client, the chat tool teardown, the asset purge).
const ledger = () => import('../../modules/billing/lib/metering/ledgerOwner.js');
const coreErasure = () => import('../../modules/core/controller/operations/erasePersonMemories.js');
const erasure = () => import('../../modules/platform/controller/operations/erasePersonData.js');

authNeeds.provide('ownerLedgerSnapshotFresh', 'billing', async (tx, db, owner) => (await ledger()).assertLedgerSnapshotFresh(tx, db, owner));
authNeeds.provide('beforePersonMemoriesErased', 'core', async (tx, userId) => (await coreErasure()).assertPersonMemoriesMayBeErased(tx, userId));
authNeeds.provide('erasePersonOwnedData', 'platform', async (tx, userId) => (await erasure()).erasePersonOwnedData(tx, userId));
authNeeds.provide('releasePersonHoldsAndSessions', 'platform', async (tx, userId) => (await erasure()).releasePersonHoldsAndSessions(tx, userId));
authNeeds.provide('erasePersonConnections', 'platform', async (tx, userId) => (await erasure()).erasePersonConnections(tx, userId));
authNeeds.provide('erasePersonMemberships', 'platform', async (tx, userId) => (await erasure()).erasePersonMemberships(tx, userId));
authNeeds.provide('deleteOwnerSecrets', 'platform', async (tx, ownerType, ownerId) => (await erasure()).deleteOwnerSecrets(tx, ownerType, ownerId));
authNeeds.provide('detachOwnerFromLedger', 'billing', async (tx, owner) => (await ledger()).detachOwnerFromLedger(tx, owner));
authNeeds.provide('endPersonGrants', 'platform', async (tx, userId) => (await erasure()).endPersonGrants(tx, userId));
authNeeds.provide('removeOrganizationChatTools', 'platform', async (tx, organizationId, deletedBy) => (await erasure()).removeOrganizationChatTools(tx, organizationId, deletedBy));

// `auth`'s slot for a member who leaves an organization. Loaded on the call, like the rest.
const departure = () => import('../../modules/platform/lib/grants/departure.js');

authNeeds.provide('endDepartedMemberGrants', 'platform', async (tx, organizationId, userId, how) => (await departure()).endDepartedMemberGrants(tx, organizationId, userId, how));

// `core`'s two slots of a memory's change (`core/needs.ts`), under the composition's names. Loaded on the call, like
// the rest. No test mocks the fillers' file or `platform/lib/questions/index.js`, which it imports.
const containment = () => import('../../modules/platform/lib/questions/memoryContainment.js');

coreNeeds.provide('beforeMemoryRemoved', 'platform', async (tx, removal) => (await containment()).questionsBeforeMemoryRemoved(tx, removal));
coreNeeds.provide('beforeMemoryReconfigured', 'platform', async (tx, reconfiguration) => (await containment()).questionLogBeforeMemoryReconfigured(tx, reconfiguration));

// `core`'s slot `ownedNodeFamilies`, under the composition's name. `core`'s doors call it inside loops and it answers
// at once, so it cannot load its module on the call; and it must not be imported here either, because two test files
// replace `platform/lib/bootPrompt.js` with `vi.mock` and a module this file imports is evaluated before a test's
// mocks apply. So the families are loaded before the first test of each file, when the file's mocks are in place.
// A door called earlier than that (while a test file is being collected) is refused, never answered with no family.
let nodeFamilies: readonly OwnedNodeFamily[] | null = null;

beforeAll(async () => {
  nodeFamilies = (await import('../../modules/platform/lib/ownedNodeFamilies.js')).platformNodeFamilies;
});

coreNeeds.provide('ownedNodeFamilies', 'platform', () => {
  if (nodeFamilies === null) {
    throw new Error(
      "core's slot ownedNodeFamilies was read before the test setup loaded the families (src/composition/test/registerHooks.ts " +
        'loads them before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  return nodeFamilies;
});

// `core`'s effect slot `nodesUsed`, under the composition's name. `core`'s doors call it synchronously and it returns at
// once, so it cannot load its module on the call (a filler that loaded first would start the use record later than a
// server does); and it must not be imported here either, because a test mocks `analytics/lib/usageRecorder.js` and a
// module this file imports is evaluated before a test's mocks apply. So, like the families above, the recorder is
// loaded before the first test of each file, when the file's mocks are in place, and it is the instance the test file's
// own imports bound (the one whose writes `cleanDb` waits for).
let recordNodeUsage: SlotFunction<CoreNeeds['nodesUsed']> | null = null;

beforeAll(async () => {
  recordNodeUsage = (await import('../../modules/analytics/lib/usageRecorder.js')).recordNodeUsage;
});

coreNeeds.provide('nodesUsed', 'analytics', (db, use, nodes, user) => {
  if (recordNodeUsage === null) {
    throw new Error(
      "core's slot nodesUsed was called before the test setup loaded the usage recorder (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  recordNodeUsage(db, use, nodes, user);
});

// `core`'s effect slot `nodesMoved`, under the composition's name, for the same reasons: `moveNode` calls it
// synchronously right after its commit (a test asserts the mirror was asked as soon as the move answers), and many
// tests mock `tools/gh/integrations/github/mirrorNodeMove.js`, which the filler's file imports. So the filler is loaded
// before the first test of each file, when that file's mocks are in place.
let mirrorMovedNodes: SlotFunction<CoreNeeds['nodesMoved']> | null = null;

beforeAll(async () => {
  mirrorMovedNodes = (await import('../../tools/gh/integrations/github/nodesMovedFiller.js')).mirrorMovedNodes;
});

coreNeeds.provide('nodesMoved', 'tools/gh', (db, move) => {
  if (mirrorMovedNodes === null) {
    throw new Error(
      "core's slot nodesMoved was called before the test setup loaded the mirror (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  return mirrorMovedNodes(db, move);
});

// `core`'s effect slot `embeddingSpent`, under the composition's name. Loaded on the call, like the slots of a deletion:
// the embedding job awaits it, and tests mock `billing/lib/metering/index.js`, which the filler's file imports.
const embeddingSpend = () => import('../../modules/billing/lib/metering/embeddingSpend.js');

coreNeeds.provide('embeddingSpent', 'billing', async (db, spend) => (await embeddingSpend()).recordEmbeddingSpend(db, spend));

// `core`'s slot `recordedCall`, under the composition's name. It wraps a door's call, so a filler that loaded its module
// first would start the call later than a server does; and a module this file imports is evaluated before a test's
// mocks apply. So, like the slots above, `team`'s recorder is loaded before the first test of each file.
let recordedKeyCall: CoreNeeds['recordedCall'] | null = null;

beforeAll(async () => {
  recordedKeyCall = (await import('../../modules/team/lib/hostOperations/hostKey.js')).recordedKeyCall;
});

coreNeeds.provide('recordedCall', 'team', (db, caller, use, call, countOf) => {
  if (recordedKeyCall === null) {
    throw new Error(
      "core's slot recordedCall was called before the test setup loaded team's recorder (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  return recordedKeyCall(db, caller, use, call, countOf);
});

// `core`'s answer slot `urnKinds`, the composition's lists under its names and in its order (`platform`, then `proj`).
// Each list states its kinds' type words and `#data` acceptance and loads a kind's resolver only when a URN of the kind
// is resolved (`platform/lib/urnKinds.ts`), so importing the lists here loads no resolver graph, and a test's `vi.mock`
// of a module a resolver calls still applies when the resolver is loaded.
coreNeeds.provide('urnKinds', 'platform', platformUrnKindList);
coreNeeds.provide('urnKinds', 'proj', projUrnKindList);

// `core`'s answer slot `sharedDataFields`, under the composition's name. Loaded on the call, like the slots of a deletion:
// the reads await it, and a module this file imports is evaluated before a test's mocks apply.
const sharedFields = () => import('../../modules/platform/lib/declaredMemoryWideFields.js');

coreNeeds.provide('sharedDataFields', 'platform', async (db, memory) => (await sharedFields()).declaredMemoryWideFields(db, memory));

// `core`'s required slot `memoryAccessRules`, the composition's record under its name. The record states each rule's key
// and loads the body of an answer when it is asked (`platform/lib/auth/memoryAccessRules.ts` imports only types), so
// importing it here loads none of `platform`'s modules, and a test's `vi.mock` of a module a body uses (the
// installations of an App, the authority anchors) still applies when the body is loaded. Every member it answers on
// the call is awaited by the gate; the one synchronous read, the record itself, answers at once.
coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);

// The database client's two slots (`shared/integrations/db/needs.ts`), under the composition's names. Both are called
// inside a statement and answer at once, so neither can load its module on the call. Neither needs to:
// `core/lib/nodeTrackedFields.ts` imports nothing at run time, `platform/lib/workerReferenceError.ts` imports only
// `graphql` and the generated client, and no test mocks any of the three.
dbClientNeeds.provide('authoredNodeFields', 'core', authoredNodeFields);
dbClientNeeds.provide('refusalOfDatabaseError', 'platform', workerReferenceError);

// The setup stands in for the composition, so it also says the registers are filled (`shared/lib/needs.ts`).
markNeedsComposed();
