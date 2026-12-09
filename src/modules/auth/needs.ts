/**
 * What `auth` needs from the modules above it (#6153; decision D2 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`).
 *
 * `auth` is at the bottom of the memory layer and imports no module above it. Where it has to ask one, it declares
 * the question here as a slot, and the composition (`src/composition/hooks.ts`) fills the slot. The first two slots
 * are optional: a deployment without the module that fills one gets the stated default. A process that reads a slot
 * without having loaded the composition gets no default; it is refused (`NeedsNotComposedError`).
 *
 * | Slot | What `auth` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `refuseReservedHandle` | May a user take this handle, or does a module above reserve it? The filler throws its own refusal. | `platform` (the team tag prefix) | No handle is reserved. |
 * | `organizationsOnceNamed` | Which organizations did this URN name before a rename? (P4 of the discussion, turn 077) | `core` (the alias map, `urn_aliases`) | No organization has an old name. |
 *
 * ## Deleting an owner (slice D; Holger, 2026-12-08, turn 140 of the discussion)
 *
 * Erasing a person (`controller/operations/deleteUser.ts`) and deleting an organization
 * (`controller/operations/softDeleteOrganization.ts`) each run in ONE transaction that also removes what the modules
 * above hold for that owner. `auth` owns the transaction and its order; the rows belong to the modules above. So each
 * place where the transaction leaves `auth`'s tables is a slot, AT THE PLACE IT HAS IN THE ORDER TODAY, and the
 * owning module fills it. No statement changed place when the slots were cut
 * (`controller/operations/deleteUserStatementOrder6153.test.ts` holds the sequence against a recording made before,
 * and `composition/test/ownerDeletionNeeds6153.test.ts` holds the fillers a server has to the same recording).
 * Merging two of these slots, or moving one, changes the order of locks and deletes of an erasure: a change of
 * behaviour that needs its own decision.
 *
 * **All of them are required.** A composition that leaves one empty does not start, and the deletion throws: an
 * absent module must never mean that an erasure silently skipped its rows.
 *
 * **What every filler can rely on, and must keep to:** it runs inside the caller's SERIALIZABLE transaction, on the
 * client it is given; the person's row (or the organization's) is locked `FOR UPDATE` by the caller before the first
 * slot; the whole transaction may be run again after a serialization failure or a deadlock, so a filler has no effect
 * outside the database. What must happen outside it (a call to a tool, a purge of file bytes) is returned as an
 * {@link AfterCommit} and run by the caller once, after the commit, in the order the caller states.
 *
 * | Slot, in the order of a person's erasure | Filled by | What it does there |
 * |---|---|---|
 * | `ownerLedgerSnapshotFresh` | `billing` | Refuses (stale snapshot, retried) when a credit ledger entry for the owner committed after the transaction's snapshot. Also asked once per organization that dies with the person. |
 * | `beforePersonMemoriesErased` | `core` | Asks, for every memory the erasure removes, whether a module holds it (the question log); locks those memory rows. |
 * | `erasePersonOwnedData` | `platform` | Detaches other people's memories from the person's Apps, collects the file keys of the doomed memories, deletes the person's agent imports, runs, Apps, counters, worker castings and Agents, then their memories. Returns the purge of the file bytes. |
 * | `releasePersonHoldsAndSessions` | `platform` | Clears the worker names the person held and deletes the person's sessions. |
 * | `erasePersonConnections` | `platform` | Deletes the person's mailbox, calendar and drive connections and the grants on them. Returns the teardown at the tools. |
 * | `erasePersonMemberships` | `platform` | Deletes the person's memory shares and memberships, App memberships, subscriptions, dashboard, config templates and pending setups. |
 * | `deleteOwnerSecrets` | `platform` | Deletes the owner's own secrets (a person's, or an organization's). |
 * | `detachOwnerFromLedger` | `billing` | Removes the owner link from the owner's credit ledger entries, which are kept. Asked after the owner's row is soft-deleted (the ledger's trigger admits it only then). |
 * | `endPersonGrants` | `platform` | Ends the grants the person held and removes the person as issuer and requester. The last locks of the transaction. |
 * | `removeOrganizationChatTools` (an organization only) | `platform` | Soft-deletes the organization's Telegram and Slack registrations. Returns the teardown at the tools. |
 *
 * ## A member leaves an organization
 *
 * Removing a member (`removeOrgMember`, `api/graphql/schema/resolvers.mutation.org.ts`) soft-deletes the membership
 * and revokes the invitations the person issued, in one SERIALIZABLE transaction, and then asks the module above for
 * what the person held in that organization. Required, for the reason the deletion slots are: an absent module must
 * never mean that a removed member silently kept something. The filler runs in the caller's transaction, AFTER the
 * membership row is soft-deleted, and may be run again with the whole transaction.
 *
 * | Slot | Filled by | What it does there |
 * |---|---|---|
 * | `endDepartedMemberGrants` | `platform` | Ends the grants the person holds in the Apps of that organization (#4171), recording whether the person left or was removed (#4180). The last statement of the transaction. |
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds } from '../../shared/lib/needs.js';
import type { OwnerRef } from './lib/owner.js';

/** What a filler leaves to be done once the deletion has committed: started by the caller, never awaited, never failing the deletion. */
export type AfterCommit = () => void;

/** How a membership of an organization ended: the person removed it themselves, or another caller did. */
export type MemberDeparture = 'left' | 'removed';

export interface AuthNeeds {
  /**
   * Called with a handle already trimmed and lowercased, before `auth`'s own checks of it. Not in a transaction.
   * A filler that reserves the handle throws the refusal the caller should see; otherwise it returns.
   */
  refuseReservedHandle: (handle: string) => void;
  /**
   * The organizations `lookupUrn` (normalized for lookup) used to name. `findLive` receives candidate ids and applies
   * the caller's own liveness filter, so the filler never decides what the caller may see. Runs on the client it is
   * given, which may be the caller's transaction. Answers enough rows to tell one match from several.
   */
  organizationsOnceNamed: <T extends { id: string }>(
    db: Pick<PrismaClient, 'urnAlias'>,
    lookupUrn: string,
    findLive: (ids: string[]) => Promise<T[]>,
  ) => Promise<T[]>;

  // Deleting an owner: see the head of this file. Each runs in the caller's transaction `tx`.
  /** `db` is a client outside the transaction, for the fresh read the snapshot is compared with. Throws `AuthoritySnapshotStale`. */
  ownerLedgerSnapshotFresh: (tx: Prisma.TransactionClient, db: PrismaClient, owner: OwnerRef) => Promise<void>;
  /** Throws the refusal of the module that holds one of the memories; nothing has been written yet when it is asked. */
  beforePersonMemoriesErased: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  erasePersonOwnedData: (tx: Prisma.TransactionClient, userId: string) => Promise<AfterCommit>;
  releasePersonHoldsAndSessions: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  erasePersonConnections: (tx: Prisma.TransactionClient, userId: string) => Promise<AfterCommit>;
  erasePersonMemberships: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  deleteOwnerSecrets: (tx: Prisma.TransactionClient, ownerType: 'user' | 'org', ownerId: string) => Promise<void>;
  detachOwnerFromLedger: (tx: Prisma.TransactionClient, owner: OwnerRef) => Promise<void>;
  endPersonGrants: (tx: Prisma.TransactionClient, userId: string) => Promise<void>;
  /** `deletedBy` is who the removed registrations are recorded as deleted by. */
  removeOrganizationChatTools: (tx: Prisma.TransactionClient, organizationId: string, deletedBy: string | null) => Promise<AfterCommit>;

  // A member leaves an organization: see the head of this file. Runs in the caller's transaction `tx`.
  /**
   * `departure` is `left` when the acting person removed their own membership and `removed` when someone else, or a
   * caller that is no person, did. Asked only for a membership this transaction ended, never for one already ended.
   */
  endDepartedMemberGrants: (tx: Prisma.TransactionClient, organizationId: string, userId: string, departure: MemberDeparture) => Promise<void>;
}

export const authNeeds = defineNeeds<AuthNeeds>('auth', {
  refuseReservedHandle: { otherwise: () => {} },
  organizationsOnceNamed: { otherwise: async () => [] },
  ownerLedgerSnapshotFresh: { required: true },
  beforePersonMemoriesErased: { required: true },
  erasePersonOwnedData: { required: true },
  releasePersonHoldsAndSessions: { required: true },
  erasePersonConnections: { required: true },
  erasePersonMemberships: { required: true },
  deleteOwnerSecrets: { required: true },
  detachOwnerFromLedger: { required: true },
  endPersonGrants: { required: true },
  removeOrganizationChatTools: { required: true },
  endDepartedMemberGrants: { required: true },
});
