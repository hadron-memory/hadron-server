/**
 * `platform`'s part of deleting an owner (#6153, `auth` slice D): the fillers of `auth`'s slots for erasing a person
 * and deleting an organization (`auth/needs.ts`, "Deleting an owner"). The statements are those of `auth`'s account
 * deletion (`auth/controller/operations/deleteUser.ts`) and organization deletion, moved here unchanged and in the
 * order they had; where they alternate with `core`'s tables, `core`'s own functions are called at that place
 * (`core/controller/operations/erasePersonMemories.ts`).
 *
 * `auth` owns the transaction and the order of the slots. Every function here runs in that SERIALIZABLE transaction,
 * which may be run again, so nothing here has an effect outside the database: what must happen outside it is
 * returned as an `AfterCommit` and started by `auth` once, after the commit.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { AfterCommit } from '../../../auth/needs.js';
import { purgeCollectedAssetObjects } from '../../../core/lib/asset/purge.js';
import {
  collectPersonMemoryAssetKeys, erasePersonConfigTemplates, erasePersonMemories, erasePersonMemoryLinks,
} from '../../../core/controller/operations/erasePersonMemories.js';
import { dispatchChatToolTeardown, softDeleteChatToolConnections } from '../../lib/chatToolTeardown.js';
import { deleteToolConnection } from '../../lib/emailClient.js';
import { endHeldGrants } from '../../lib/grants/departure.js';
import { deleteSecretsForOwner } from '../../lib/secrets.js';
import { detachAppOwnerMemories } from './detachAppOwnerMemories.js';

/**
 * `auth`'s slot `erasePersonOwnedData`: hard-erase what the person owns, in FK-safe order.
 *
 * FIRST, before anything is deleted, the asset keys of every doomed memory are collected (see
 * `collectPersonMemoryAssetKeys` for why that precedes the App delete). DX-C: deleting an account never erases another
 * user's strict-owner holdings through its owned Apps, so those are detached before the asset-key collection.
 *
 * @returns the purge of the deleted memories' file bytes: the Asset rows went with the cascade, so the collected keys
 *   are the last record of the bytes. Best-effort; a dead object store must log, not fail.
 */
export async function erasePersonOwnedData(tx: Prisma.TransactionClient, userId: string): Promise<AfterCommit> {
  const ownedApps = await tx.app.findMany({ where: { ownerUserId: userId }, select: { id: true } });
  await detachAppOwnerMemories(tx, ownedApps.map(app => app.id), userId);
  const assetKeys = await collectPersonMemoryAssetKeys(tx, userId);

  // AgentImport.importedAgent is ON DELETE RESTRICT — drop import edges
  // onto the target's agents first (the parent-side FK cascades).
  await tx.agentImport.deleteMany({
    where: { importedAgent: { ownerUserId: userId } },
  });
  // #5077 (cor:aut:020:03): the runs of the person's Apps go with the person. `app_runs` has no foreign key to `apps`, so
  // the App delete below does not remove them, and the user row is kept as a tombstone, so the cascade on
  // `app_runs.owner_user_id` never fires here. Usage events and ledger entries are not linked to a run by a foreign key
  // and stay. The run's served prompt, manual pin, poll bindings and event receipts go by their own cascades.
  await tx.appRun.deleteMany({ where: { ownerUserId: userId } });
  // User-owned Apps: after foreign strict-owner holdings detach, the
  // App cascade removes the remaining app-scoped memories, keys,
  // members, installs, schedules, webhooks, pending setups — and
  // their Worker castings (Worker.appId cascades).
  await tx.app.deleteMany({ where: { ownerUserId: userId } });
  // #5074: the person's own daily counters (`user` scope; no foreign key, so no cascade). Idempotent under retry.
  await tx.quotaCounter.deleteMany({ where: { scopeKind: 'user', scopeId: userId } });
  // Worker castings of the target's agents: `Worker.agentId` is ON DELETE
  // RESTRICT (#974), so any surviving casting would fail the agent delete
  // below with P2003 and roll back the whole erasure. In v1 this set is
  // empty by construction — a user-owned agent is strictly PERSONAL, so
  // it can only ever be cast in the owner's OWN Apps, which the App
  // cascade above just took — but the explicit sweep keeps account
  // erasure whole if agent sharing is ever relaxed (PR #978 review,
  // Copilot). Erasure wins over worker-name permanence for the erased
  // user's own castings, deliberately.
  await tx.worker.deleteMany({ where: { agent: { ownerUserId: userId } } });
  // #2044 / R94 C: another App's install memory of one of these Agents is neither erased nor a
  // blocker. `Memory.installOfAgentId` is ON DELETE SET NULL: the agent delete below detaches
  // it and it stays with its App (`isInstallMemory`), whose managers may delete it (R45).
  // User-owned Agents (before memories: their system memories are owned
  // rows swept by the memory pass — Agent.systemMemoryId carries no FK).
  await tx.agent.deleteMany({ where: { ownerUserId: userId } });
  await erasePersonMemories(tx, userId);

  return () => { void purgeCollectedAssetObjects(assetKeys, `deleteUserAccount(${userId})`); };
}

/** `auth`'s slot `releasePersonHoldsAndSessions`. */
export async function releasePersonHoldsAndSessions(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  // #1050 — RELEASE the names this person held. The FK is ON DELETE SET
  // NULL, but this operation SOFT-deletes the User row, so that action
  // never fires: an unauthenticatable tombstone would go on holding every
  // one of its names forever, and each subsequent binder would be refused
  // WORKER_HELD by an account that cannot release them. Holding is meant to
  // stop a name being taken from someone who is still there, not to strand
  // it behind someone who is gone (PR #1052 review, Codex P2).
  //
  // The castings themselves are untouched — the name stays permanently
  // allocated to them, and their worklog and handoff history stay intact
  // (cor:agt:020:02). Only the hold is cleared.
  await tx.worker.updateMany({
    where: { heldByUserId: userId },
    data: { heldByUserId: null, heldAt: null },
  });
  await tx.session.deleteMany({ where: { userId } });
}

/**
 * `auth`'s slot `erasePersonConnections`: provider mailbox/calendar/drive tokens; ConnectionGrants on these
 * connections cascade with them.
 *
 * @returns the provider-sidecar teardown: the tools hold their own copy of the OAuth credential and change
 *   subscriptions, so deleting the core ExchangeConnection rows alone would leave those live. Outside the transaction
 *   (external I/O must not ride a retried SERIALIZABLE body) and fire-and-forget per the deleteToolConnection
 *   contract: the DB effect is already durable, a dead sidecar must log, not fail.
 */
export async function erasePersonConnections(tx: Prisma.TransactionClient, userId: string): Promise<AfterCommit> {
  // Collect provider+toolConnectionId first — the caller tears the sidecar copies down post-commit.
  const toolConnections = await tx.exchangeConnection.findMany({
    where: { userId, toolConnectionId: { not: null } },
    select: { provider: true, toolConnectionId: true },
  }) as Array<{ provider: string; toolConnectionId: string }>;
  await tx.exchangeConnection.deleteMany({ where: { userId } });
  // Grants the target issued on connections that survive elsewhere
  // (defensive — connections are owner-keyed, so normally swept above).
  await tx.connectionGrant.deleteMany({ where: { grantedByUserId: userId } });
  return () => {
    for (const c of toolConnections) {
      void deleteToolConnection(c.provider, c.toolConnectionId);
    }
  };
}

/** `auth`'s slot `erasePersonMemberships`: what links the person to memories, Apps and Agents that survive. */
export async function erasePersonMemberships(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await erasePersonMemoryLinks(tx, userId);
  await tx.appMember.deleteMany({ where: { userId } });
  await tx.agentSubscription.deleteMany({ where: { userId } });
  await tx.dashboardWidget.deleteMany({ where: { userId } });
  await tx.dashboardWidgetPreset.deleteMany({ where: { userId } });
  await erasePersonConfigTemplates(tx, userId);
  await tx.pendingSetup.deleteMany({ where: { userId } });
}

/**
 * `auth`'s slot `deleteOwnerSecrets`: the owner's own secrets (#677). App- and memory-scoped secrets under an
 * organization are cleaned up when those entities are themselves deleted.
 */
export async function deleteOwnerSecrets(tx: Prisma.TransactionClient, ownerType: 'user' | 'org', ownerId: string): Promise<void> {
  await deleteSecretsForOwner(tx, ownerType, ownerId);
}

/**
 * `auth`'s slot `endPersonGrants` (#3690, S2a-h, cor:acl:140:03 and :08, ruling 0255 item 3). Asked AFTER the person's
 * soft delete: the database lets an issuer link go only for an erased person (a users row that is soft-deleted or
 * gone), and that is true only from there.
 *  - Grants this person HOLDS end (the grant allows nothing and the record stays, holder id sealed). The soft delete
 *    fires no foreign-key action, so this is explicit; the Agents, Workers and Apps erased earlier ended theirs by
 *    the delete triggers.
 *  - Grants this person ISSUED stay as they were, with the issuer link gone and the reason kept (`:08`); one row can
 *    be both.
 * Last among the writes that lock grant rows, so the grant row lock is the last lock the transaction takes.
 */
export async function endPersonGrants(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await endHeldGrants(tx, 'user', userId, 'USER_ERASED');
  // #3998: secret_read_clients.issuer_user_id stays sealed history; client authorization reads this current grant link.
  await tx.$executeRaw`UPDATE grants SET issuer_user_id = NULL WHERE issuer_user_id = ${userId}`;
  // #3813 / cor:acl:140:08, ruling 0265: a requester's link dies in this same erasure transaction.
  // This is not a signed term; grant state, reason and signature bytes stay unchanged.
  await tx.$executeRaw`UPDATE grants SET requested_by_user_id = NULL WHERE requested_by_user_id = ${userId}`;
}

/**
 * `auth`'s slot `removeOrganizationChatTools` (#4828): the organization's Telegram and Slack registrations go in the
 * deletion's own transaction. A row already deleted is not returned, so a repeat asks nothing.
 *
 * @returns the request to the tools to drop their side, for after the commit.
 */
export async function removeOrganizationChatTools(tx: Prisma.TransactionClient, organizationId: string, deletedBy: string | null): Promise<AfterCommit> {
  const teardowns = await softDeleteChatToolConnections(tx, { organizationId }, deletedBy);
  return () => dispatchChatToolTeardown(teardowns);
}
