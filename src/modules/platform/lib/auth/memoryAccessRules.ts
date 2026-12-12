/**
 * #6153: `platform`'s record of the access rules `core`'s memory gate asks (`core/needs.ts`, "Who may read or write a
 * memory"). Each rule states its key (kind, operations, effect) here, and each of its answers loads the module that holds
 * the body when it is first asked: the bodies are `platform`'s existing functions, unchanged, so a rule answers exactly
 * what the direct call answered, with the client `core` hands over.
 *
 * This file imports no value at load, only types, so registering the record (the composition, and the test setup that
 * stands in for it) loads none of `platform`'s modules, and a test's `vi.mock` of a module a body uses still applies
 * when the body is loaded.
 */
import type { MemoryAccessRules } from '../../../core/needs.js';

const definitions = () => import('./managedSystemMemory.js');
const personOwnedDefinitions = () => import('./userOwnedAgentDefinition.js');
const strictOwner = () => import('./strictOwnerHold.js');
const installAudience = () => import('./installMemory.js');
// The one body outside `lib/`: the fenced audience and the write-authority locks live beside the install memory's write
// door in `api/graphql/schema/installMemory.ts`, because most of them take the GraphQL request context and they are
// the locks that door itself takes; they were not moved for the register (#6153 keeps each body where it was). Loaded
// on the call like the others, so this file still loads no value at start.
const installFence = () => import('../../api/graphql/schema/installMemory.js');
const appIdFold = () => import('./appIdFold.js');
const participation = () => import('./appParticipation.js');
const workingMemory = () => import('./workingMemoryReach.js');
const appMemberRecord = () => import('./appIdMemberRecord.js');

export const platformMemoryAccessRules: MemoryAccessRules = {
  definitionManagers: {
    kind: 'system-row',
    operation: ['write', 'read', 'record'],
    effect: 'widens',
    manages: async ({ db, caller, memoryId }) => (await definitions()).canManageAgentSystemMemory(db, caller, memoryId),
    managed: async ({ db, userId, onlyMemoryId, restrictToOrgId }) =>
      (await definitions()).getManagedSystemMemoryIds(db, userId, onlyMemoryId, restrictToOrgId),
    personOwnedDefinition: async ({ db, memoryId }) => (await personOwnedDefinitions()).isUserOwnedAgentDefinition(db, memoryId),
  },
  strictOwnerHold: {
    kind: 'strict-owner-row',
    operation: ['read', 'write'],
    effect: 'narrows',
    legacyRowHeld: async ({ db, callAppId, userMemoryOfAgentId }) => (await strictOwner()).legacyRowHeld(db, callAppId, userMemoryOfAgentId),
    ownerHolds: async ({ db, userId, userMemoryOfAgentId }) => (await strictOwner()).ownerHolds(db, userId, userMemoryOfAgentId),
    batch: async ({ db, appId, userId, rows }) => (await strictOwner()).strictOwnerHoldBatch(db, appId, userId, rows),
  },
  installedRow: {
    kind: 'installed-row',
    operation: ['read', 'write', 'delete', 'list'],
    effect: 'replaces',
    audience: async ({ db, caller, row }) => (await installAudience()).installMemoryAudience(db, caller, row),
    fencedAudience: async ({ ctx, row }) => (await installFence()).fencedInstallAudience(ctx, row),
    readable: async ({ db, caller }) => (await installAudience()).readableInstallMemoryIds(db, caller),
    listable: async ({ db, caller }) => (await installAudience()).listableInstallMemoryIds(db, caller),
  },
  appIdReach: {
    kind: 'any-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'widens',
    reach: async ({ db, caller }) => (await appIdFold()).getPrincipalAppMemoryAccess(db, caller),
    participatingAppIds: async ({ db, caller }) => (await participation()).participantAppIds(db, caller, { includeMemberships: true }),
  },
  workingMemoryReach: {
    kind: 'app-row',
    operation: ['read', 'write', 'list', 'record'],
    effect: 'widens',
    reach: async ({ db, caller }) => (await workingMemory()).getWorkerMemoryAccess(db, caller),
  },
  personOwnedAppIdMembers: {
    kind: 'app-row',
    operation: ['read', 'write'],
    effect: 'widens',
    // `hold` absent is the read gate's call, which passed no options; present, the write gate's `{ hold: true }`.
    isMember: async ({ db, caller, row, hold }) =>
      (await participation()).isUserOwnedTeamSpaceMember(db, caller, row, hold === undefined ? undefined : { hold }),
    members: async ({ db, caller, rows }) => (await participation()).userOwnedTeamSpaceIdsForMember(db, caller, rows),
  },
  appIdMemberRecord: {
    kind: 'any-row',
    operation: ['record'],
    effect: 'widens',
    memberApp: async ({ db, userId, appId }) => (await appMemberRecord()).appMemberRowApp(db, userId, appId),
  },
  writeAuthorityLocks: {
    first: async ({ tx, ctx, memoryId }) => (await installFence()).lockInstallAuthorityFirst(tx, ctx, memoryId),
    allFirst: async ({ tx, ctx, memoryIds }) => (await installFence()).lockInstallAuthoritiesFirst(tx, ctx, memoryIds),
    anchors: async ({ db, caller, memoryId }) => (await installFence()).memoryAuthorityAnchors(db, caller, memoryId),
  },
};

/** The slot's filler: the record, at once. */
export const platformAccessRules = (): MemoryAccessRules => platformMemoryAccessRules;
