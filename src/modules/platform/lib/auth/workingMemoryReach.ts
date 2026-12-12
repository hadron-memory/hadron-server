/**
 * #6153 (S4): the working memories a caller holds or manages, moved here from `core/mcp/access-control.ts` with its text
 * unchanged. `core`'s gate asks it through its register of access rules (`core/needs.ts`, the rule
 * `workingMemoryReach`), filled by `platform`'s record (`./memoryAccessRules.ts`).
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { isAppTenantRow } from '../../../core/lib/auth/appIdTenant.js';

/**
 * Worker working-memory access for its current holder and App managers
 * (cor:acl:010:01), including a user-owned App's distinct holder. The memory
 * must belong to the same App and tenant owner as the live casting.
 */
export async function getWorkerMemoryAccess(
  db: PrismaClient,
  auth: Pick<AuthContext, 'userId' | 'impersonation'>,
): Promise<string[]> {
  if (!auth.userId) return [];
  const managerMemberships = await db.orgMember.findMany({
    where: {
      userId: auth.userId, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] },
      ...(auth.impersonation ? { organizationId: auth.impersonation.orgId } : {}),
    },
    select: { organizationId: true },
  });
  const orgIds = managerMemberships.map((m) => m.organizationId);
  const workers = await db.worker.findMany({
    where: {
      memoryId: { not: null },
      app: { deletedAt: null, uninstalledAt: null },
      OR: [
        ...(!auth.impersonation ? [
          { heldByUserId: auth.userId, retiredAt: null },
          { app: { ownerUserId: auth.userId } },
        ] : []),
        { app: { organizationId: { in: orgIds } } },
      ],
    },
    select: { memoryId: true, appId: true, app: { select: { ownerUserId: true, organizationId: true } } },
  });
  if (workers.length === 0) return [];
  const memories = await db.memory.findMany({
    where: {
      id: { in: workers.map((w) => w.memoryId!).filter(Boolean) },
      class: 'app', deletedAt: null, userMemoryOfAgentId: null,
    },
    select: { id: true, appId: true, ownerUserId: true, organizationId: true },
  });
  const valid = new Map(memories.map((m) => [m.id, m]));
  return workers.filter((w) => {
    const memory = valid.get(w.memoryId!);
    return !!memory && memory.appId === w.appId && memory.ownerUserId === w.app.ownerUserId
      && isAppTenantRow(memory, w.app);
  }).map((w) => w.memoryId!);
}
