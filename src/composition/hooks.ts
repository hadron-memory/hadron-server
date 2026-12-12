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
 *
 * The same holds for a module's typed register (`needs.ts`, decision D2 of the design discussion of #6153): the
 * lower module declares slots, and this file fills them. `auth`'s register is the first; the hook files above
 * predate it and keep their own form.
 *
 * | Slot of `auth` (`needs.ts`) | Filled by |
 * |---|---|
 * | `refuseReservedHandle` | `platform` (the team tag prefix) |
 * | `organizationsOnceNamed` | `core` (the alias map) |
 * | Deleting an owner, all required, in the order of a person's erasure: | |
 * | `ownerLedgerSnapshotFresh`, `detachOwnerFromLedger` | `billing` (the credit ledger) |
 * | `beforePersonMemoriesErased` | `core` (asks its own slot below for each memory) |
 * | `erasePersonOwnedData`, `releasePersonHoldsAndSessions`, `erasePersonConnections`, `erasePersonMemberships`, `deleteOwnerSecrets`, `endPersonGrants`, `removeOrganizationChatTools` | `platform` (which calls `core` for `core`'s tables) |
 * | A member leaves an organization, required: `endDepartedMemberGrants` | `platform` (the grants the person holds in that organization's Apps) |
 *
 * | Slot of `core` (`needs.ts`) | Filled by |
 * |---|---|
 * | `beforeMemoryRemoved` (required: the server does not start without it) | `platform` (a memory that contains a question is held) |
 * | `beforeMemoryReconfigured` (required) | `platform` (a memory that contains a question log is never git-mirrored or encrypted) |
 * | `ownedNodeFamilies` (required) | `platform` (the boot-prompt family, then the question family, the message family and the chat-root family: what `core`'s generic node doors refuse, leave out of a copy, or leave out of a merge's fold; each family makes only some of these claims) |
 * | `nodesUsed` (an effect, several) | `analytics` (the usage record of a node read or written) |
 * | `nodesMoved` (an effect, several) | `tools/gh` (a committed move is mirrored into the memories' repositories) |
 * | `embeddingSpent` (an effect, optional) | `billing` (the usage unit of the platform's own embedding of a node) |
 * | `recordedCall` (an effect around a call, optional) | `team` (the use record of a host key's call) |
 * | `sharedDataFields` (an answer, optional) | `platform` (the fields the host Agent's extraction specs declare memory-wide) |
 * | `urnKinds` (an answer, several) | `platform`, then `proj` (the kinds of thing a URN can name that each owns; a type word is claimed once, checked here at the start) |
 * | `memoryAccessRules` (an answer the memory gate asks, required) | `platform` (its record of access rules: who manages a `system` memory's definition, the hold on a strict owner's memory made in an App, what a caller may do with an App's install memory, and the locks a write's authority rests on; each rule loads its body on the call) |
 *
 * | Slot of the database client (`shared/integrations/db/needs.ts`), both required | Filled by |
 * |---|---|
 * | `authoredNodeFields` | `core` (which node fields make an authored edit) |
 * | `refusalOfDatabaseError` | `platform` (the refusal for a reference to a worker that no longer exists) |
 *
 * Importing this module registers them. `registerOwnerRootHooks` is exported for a test that cleared them.
 */
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../modules/auth/lib/hooks/ownerRoot.js';
import { platformOwnerRootRenamed, platformUsersMerged } from '../modules/platform/lib/ownerRootHandlers.js';
import { authNeeds } from '../modules/auth/needs.js';
import { markNeedsComposed } from '../shared/lib/needs.js';
import { refuseReservedTeamHandle } from '../modules/platform/lib/teamTagSnapshot.js';
import { organizationsOnceNamed } from '../modules/core/lib/urnAlias.js';
import { coreNeeds } from '../modules/core/needs.js';
import { dbClientNeeds } from '../shared/integrations/db/needs.js';
import { authoredNodeFields } from '../modules/core/lib/nodeTrackedFields.js';
import { workerReferenceError } from '../modules/platform/lib/workerReferenceError.js';
import { questionLogBeforeMemoryReconfigured, questionsBeforeMemoryRemoved } from '../modules/platform/lib/questions/memoryContainment.js';
import { platformOwnedNodeFamilies } from '../modules/platform/lib/ownedNodeFamilies.js';
import { recordNodeUsage } from '../modules/analytics/lib/usageRecorder.js';
import { mirrorMovedNodes } from '../tools/gh/integrations/github/nodesMovedFiller.js';
import { recordEmbeddingSpend } from '../modules/billing/lib/metering/embeddingSpend.js';
import { recordedKeyCall } from '../modules/team/lib/hostOperations/hostKey.js';
import { platformUrnKindList } from '../modules/platform/lib/urnKinds.js';
import { projUrnKindList } from '../modules/proj/lib/urnKinds.js';
import { urnKindsByWord } from '../modules/core/lib/urnKinds.js';
import { declaredMemoryWideFields } from '../modules/platform/lib/declaredMemoryWideFields.js';
import { platformAccessRules } from '../modules/platform/lib/auth/memoryAccessRules.js';
import { endDepartedMemberGrants } from '../modules/platform/lib/grants/departure.js';
import { assertLedgerSnapshotFresh, detachOwnerFromLedger } from '../modules/billing/lib/metering/ledgerOwner.js';
import { assertPersonMemoriesMayBeErased } from '../modules/core/controller/operations/erasePersonMemories.js';
import {
  deleteOwnerSecrets, endPersonGrants, erasePersonConnections, erasePersonMemberships, erasePersonOwnedData,
  releasePersonHoldsAndSessions, removeOrganizationChatTools,
} from '../modules/platform/controller/operations/erasePersonData.js';

export function registerOwnerRootHooks(): void {
  registerOwnerRootRenamedHandler('platform', platformOwnerRootRenamed);
  registerUsersMergedHandler('platform', platformUsersMerged);
}

registerOwnerRootHooks();

/** `auth`'s slots (`auth/needs.ts`): what `auth` asks of the modules above it. */
export function provideAuthNeeds(): void {
  authNeeds.provide('refuseReservedHandle', 'platform', refuseReservedTeamHandle);
  authNeeds.provide('organizationsOnceNamed', 'core', organizationsOnceNamed);
  // Deleting an owner (`auth/needs.ts`, "Deleting an owner"): `auth` owns the transaction and asks each module for its part.
  authNeeds.provide('ownerLedgerSnapshotFresh', 'billing', assertLedgerSnapshotFresh);
  authNeeds.provide('beforePersonMemoriesErased', 'core', assertPersonMemoriesMayBeErased);
  authNeeds.provide('erasePersonOwnedData', 'platform', erasePersonOwnedData);
  authNeeds.provide('releasePersonHoldsAndSessions', 'platform', releasePersonHoldsAndSessions);
  authNeeds.provide('erasePersonConnections', 'platform', erasePersonConnections);
  authNeeds.provide('erasePersonMemberships', 'platform', erasePersonMemberships);
  authNeeds.provide('deleteOwnerSecrets', 'platform', deleteOwnerSecrets);
  authNeeds.provide('detachOwnerFromLedger', 'billing', detachOwnerFromLedger);
  authNeeds.provide('endPersonGrants', 'platform', endPersonGrants);
  authNeeds.provide('removeOrganizationChatTools', 'platform', removeOrganizationChatTools);
  // A member leaves an organization (`auth/needs.ts`, "A member leaves an organization").
  authNeeds.provide('endDepartedMemberGrants', 'platform', endDepartedMemberGrants);
}

provideAuthNeeds();

/**
 * `core`'s slots (`core/needs.ts`). Required: the module above that can hold a memory against its removal, the one that
 * can hold it against a Git mirror or encryption, and the node families the modules above own. Effects: what follows a
 * node read or write, a committed move, an embedding's spend, and the use an App key's call makes of the key. An answer:
 * the kinds of thing a URN can name that the modules above own, and the data fields everyone in a memory shares. A
 * required answer: the access rules `core`'s memory gate asks.
 */
export function provideCoreNeeds(): void {
  coreNeeds.provide('beforeMemoryRemoved', 'platform', questionsBeforeMemoryRemoved);
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', questionLogBeforeMemoryReconfigured);
  coreNeeds.provide('ownedNodeFamilies', 'platform', platformOwnedNodeFamilies);
  coreNeeds.provide('nodesUsed', 'analytics', recordNodeUsage);
  coreNeeds.provide('nodesMoved', 'tools/gh', mirrorMovedNodes);
  coreNeeds.provide('embeddingSpent', 'billing', recordEmbeddingSpend);
  coreNeeds.provide('recordedCall', 'team', recordedKeyCall);
  coreNeeds.provide('urnKinds', 'platform', platformUrnKindList);
  coreNeeds.provide('urnKinds', 'proj', projUrnKindList);
  coreNeeds.provide('sharedDataFields', 'platform', declaredMemoryWideFields);
  coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
}

provideCoreNeeds();

/** The database client's two required slots (`shared/integrations/db/needs.ts`): what it does for a module on every write. */
export function provideDbClientNeeds(): void {
  dbClientNeeds.provide('authoredNodeFields', 'core', authoredNodeFields);
  dbClientNeeds.provide('refusalOfDatabaseError', 'platform', workerReferenceError);
}

provideDbClientNeeds();

// Every register is filled: from here on a slot may be read (`shared/lib/needs.ts`). A process that never gets here
// and reads a slot is refused, so an optional slot's default is never the answer of a script that forgot this file.
markNeedsComposed();

// A URN's type word names one kind of thing: the server does not start when two kinds claim one word (`core/needs.ts`,
// "What a URN can name"). `resolveUrn` refuses the same at every read.
urnKindsByWord();
