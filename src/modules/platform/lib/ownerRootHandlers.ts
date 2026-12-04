/**
 * The handlers `platform` registers for `auth`'s owner-root hooks (#6153): the URN rename cascades.
 *
 * Step 1 of 2. The three cascade files were moved here from `auth` unchanged, and `platform` is their one handler,
 * because it is the lowest module that may see memories, Agents and Apps together. Step 2 splits each cascade into
 * the part `core` owns (memories and their aliases, the organization's own alias) and the part `platform` owns
 * (Agents, Apps, and the node URNs schedules, webhooks and poll bindings store), so that a deployment with no App
 * and no Agent still moves its memories.
 *
 * Statement order is the order the `auth` doors ran before the move: an organization's own alias first, then its
 * cascade.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { isOrganizationRootRenamed, type OwnerRootRenamed, type UsersMerged } from '../../auth/lib/hooks/ownerRoot.js';
import { recordUrnRename } from '../../core/lib/urnAlias.js';
import { mergeOwnerNamespacedUrns } from './mergeOwnerNamespacedUrns.js';
import { propagateOrgUrnRename } from './org/propagateOrgUrnRename.js';
import { renameOwnerNamespacedUrns } from './ownerUrnRename.js';

export async function platformOwnerRootRenamed(tx: Prisma.TransactionClient, fact: OwnerRootRenamed): Promise<void> {
  if (!isOrganizationRootRenamed(fact)) {
    await renameOwnerNamespacedUrns(tx, fact.owner.id, fact.oldRoot, fact.newRoot);
    return;
  }
  // #1079 — record the org's OWN alias before cascading. Organization
  // is the one renameable entity with no `legacy_urn` column (it was
  // outside the #697 migration), so until the alias map it had no
  // aliasing at all: an org rename made every published URN in the
  // tenancy unresolvable, its own included.
  await recordUrnRename(tx, {
    entityType: 'ORGANIZATION',
    entityId: fact.owner.id,
    oldUrn: fact.oldRoot,
    newUrn: fact.newRoot,
    createdBy: fact.actor,
  });
  await propagateOrgUrnRename(tx, fact.owner.id, fact.oldRoot, fact.newRoot, { createdBy: fact.actor });
}

export async function platformUsersMerged(tx: Prisma.TransactionClient, fact: UsersMerged): Promise<void> {
  await mergeOwnerNamespacedUrns(tx, fact);
}
