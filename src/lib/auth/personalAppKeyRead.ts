import type { PrismaClient } from '../../generated/prisma/index.js';
import type { AuthContext } from '../../middleware/auth.js';
import { isPureAppKeyShape } from '../appMemoryLinks.js';
import { isRunPrincipal } from './runPrincipal.js';
import { LIVE_ORG_MEMBERSHIP } from './liveOrgMembership.js';

/** #6055, cor:dmo:060:20: a user-owned App's unbound key has its owner's personal read reach only. */
export async function personalAppKeyReadIds(db: PrismaClient, auth: AuthContext, onlyId?: string): Promise<string[]> {
  if (!auth.appKeyId || !isPureAppKeyShape(auth) || isRunPrincipal(auth) || auth.requestSession?.refused || auth.requestSession?.sessionId) return [];
  const app = await db.app.findFirst({ where: { id: auth.appId, deletedAt: null, uninstalledAt: null, organizationId: null, ownerUserId: { not: null } }, select: { ownerUserId: true } });
  const owner = app?.ownerUserId;
  if (!owner) return [];
  const scope = onlyId ? { id: onlyId } : {};
  const [owned, shares, memberships] = await Promise.all([
    db.memory.findMany({ where: { ...scope, class: 'personal', userId: owner, deletedAt: null }, select: { id: true } }),
    db.memoryShare.findMany({ where: { granteeId: owner, memory: { ...scope, class: 'personal', deletedAt: null } }, select: { memory: { select: { id: true, organizationId: true } } } }),
    db.orgMember.findMany({ where: { userId: owner, ...LIVE_ORG_MEMBERSHIP }, select: { organizationId: true } }),
  ]);
  const orgs = new Set(memberships.map(m => m.organizationId));
  return [...new Set([...owned.map(m => m.id), ...shares.filter(s => s.memory.organizationId === null || orgs.has(s.memory.organizationId)).map(s => s.memory.id)])];
}
