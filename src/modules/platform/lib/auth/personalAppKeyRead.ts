import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { isPureAppKeyShape } from '../../../auth/lib/auth/pureAppKeyShape.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { listAppInstallations } from '../appInstallations.js';

/** #6055 / QCT A: an unbound user-owned App key reads the owner's personal reach within its selected App. */
export async function personalAppKeyReadIds(db: PrismaClient, auth: AuthContext, onlyId?: string): Promise<string[]> {
  if (!auth.appId || !auth.appKeyId || !isPureAppKeyShape(auth) || isRunPrincipal(auth) || auth.requestSession?.refused || auth.requestSession?.sessionId) return [];
  const appId = auth.appId;
  const app = await db.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: null, organizationId: null, ownerUserId: { not: null } }, select: { ownerUserId: true } });
  const owner = app?.ownerUserId;
  if (!owner) return [];
  const installations = await listAppInstallations(db, appId);
  const scope = {
    ...(onlyId ? { id: onlyId } : {}),
    OR: [
      { appId },
      { appId: null, userMemoryOfAgentId: null },
      { appId: null, userMemoryOfAgentId: { in: installations.map(row => row.agentId) } },
    ],
  };
  const [owned, shares, memberships] = await Promise.all([
    db.memory.findMany({ where: { ...scope, class: 'personal', userId: owner, deletedAt: null }, select: { id: true } }),
    db.memoryShare.findMany({ where: { granteeId: owner, memory: { ...scope, class: 'personal', deletedAt: null } }, select: { memory: { select: { id: true, organizationId: true } } } }),
    db.orgMember.findMany({ where: { userId: owner, ...LIVE_ORG_MEMBERSHIP }, select: { organizationId: true } }),
  ]);
  const orgs = new Set(memberships.map(m => m.organizationId));
  return [...new Set([...owned.map(m => m.id), ...shares.filter(s => s.memory.organizationId === null || orgs.has(s.memory.organizationId)).map(s => s.memory.id)])];
}
