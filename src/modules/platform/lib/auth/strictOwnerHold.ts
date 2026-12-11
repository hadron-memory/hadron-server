/**
 * #6153: `platform`'s answers to the strict-owner hold of `core`'s memory access gate (`core/needs.ts`, "Who may read or
 * write a memory", rule `strictOwnerHold`). A personal or private memory made in an App, reached by its owner under a
 * selected App: does that App still have the memory's Agent installed (a legacy row with no `app_id`), and does the
 * owner still hold an active AgentSubscription to it? The bodies are the ones `core/mcp/access-control.ts` ran inline
 * (`canWriteToMemory`, `canReadMemoryRow` and the batch preload of `filterReadableMemoryIds`), moved unchanged: the
 * same queries, on the client `core` hands over, in the same order.
 *
 * Loaded on the call by `./memoryAccessRules.ts`, so registering the rules loads none of this.
 */
import type { AgentSubscription, PrismaClient } from '../../../../generated/prisma/index.js';
import type { StrictOwnerHoldBatch, StrictOwnerHoldRow } from '../../../core/needs.js';
import { isActiveAgentSubscription } from '../agentSubscription.js';
import { isAgentInstalled } from '../appAgent.js';
import { listAppInstallations } from '../appInstallations.js';

type SubscriptionReadRow = Pick<AgentSubscription, 'activatedAt' | 'expiresAt' | 'revokedAt'>;

/** A legacy row (no `app_id`): is its Agent installed in the App the call is evaluated as? */
export async function legacyRowHeld(db: PrismaClient, callAppId: string, userMemoryOfAgentId: string): Promise<boolean> {
  return isAgentInstalled(db, callAppId, userMemoryOfAgentId);
}

/** Does the owner still hold an active AgentSubscription to the memory's Agent? */
export async function ownerHolds(db: PrismaClient, userId: string, userMemoryOfAgentId: string): Promise<boolean> {
  const sub = await db.agentSubscription.findUnique({
    where: {
      userId_agentId: {
        userId,
        agentId: userMemoryOfAgentId,
      },
    },
  });
  return !(!sub || !isActiveAgentSubscription(sub));
}

/**
 * The two lookups above, preloaded once for a batch of candidate rows read by a caller with a selected App and a user
 * (the preload `filterReadableMemoryIds` made). Its answers are synchronous, as the preloaded sets were.
 */
export async function strictOwnerHoldBatch(
  db: PrismaClient,
  appId: string,
  userId: string,
  memories: readonly StrictOwnerHoldRow[],
): Promise<StrictOwnerHoldBatch> {
  const ownedPersonal = memories.filter(
    (memory) =>
      (memory.class === 'personal' || memory.class === 'private') &&
      memory.userId === userId &&
      memory.userMemoryOfAgentId !== null,
  );
  const legacyAgentIds = [
    ...new Set(
      ownedPersonal
        .filter((memory) => memory.appId === null)
        .map((memory) => memory.userMemoryOfAgentId!),
    ),
  ];
  const installed = legacyAgentIds.length
    ? (await listAppInstallations(db,appId)).filter(row=>legacyAgentIds.includes(row.agentId))
    : [];
  const installedAgentIds = new Set(installed.map((row) => row.agentId));

  const subscriptionAgentIds = [
    ...new Set(
      ownedPersonal
        .filter(
          (memory) =>
            memory.appId === appId ||
            (memory.appId === null && installedAgentIds.has(memory.userMemoryOfAgentId!)),
        )
        .map((memory) => memory.userMemoryOfAgentId!),
    ),
  ];
  const subscriptions = subscriptionAgentIds.length
    ? await db.agentSubscription.findMany({
        where: { userId, agentId: { in: subscriptionAgentIds } },
        select: { agentId: true, activatedAt: true, expiresAt: true, revokedAt: true },
      })
    : [];
  const subscriptionsByAgentId: Map<string, SubscriptionReadRow> = new Map(
    subscriptions.map(({ agentId, ...subscription }) => [agentId, subscription]),
  );

  return {
    legacyRowHeld: (userMemoryOfAgentId) => installedAgentIds.has(userMemoryOfAgentId),
    ownerHolds: (userMemoryOfAgentId) => {
      const sub = subscriptionsByAgentId.get(userMemoryOfAgentId);
      return !(!sub || !isActiveAgentSubscription(sub));
    },
  };
}
