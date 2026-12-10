/**
 * Fixture for a write attributed to a Worker (#6153). It stood in `shared/test/helpers.ts`; it builds `platform`'s
 * rows (an Agent, an App, a Worker, a session) with `platform`'s and `auth`'s constants, which `shared` may not
 * import, so it is `platform`'s test helper. The function is unchanged.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import { LIVE_ORG_MEMBERSHIP } from '../../auth/lib/auth/liveOrgMembership.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';

/** #1162: attribution fixtures must name a real Worker, not an invented audit id. */
export async function createDbWorkerAttribution(db: PrismaClient, userId: string, workerId: string, sessionId?: string): Promise<void> {
  const suffix = generateId();
  const membership = await db.orgMember.findFirst({ where: { userId, ...LIVE_ORG_MEMBERSHIP } });
  const ownership = membership ? { organizationId: membership.organizationId } : { ownerUserId: userId };
  const agent = await db.agent.create({ data: { ...ownership, name: 'Attribution fixture', urn: `fixture-${suffix}.example:role` } });
  const app = await db.app.create({ data: { ...ownership, name: 'Attribution fixture', urn: `fixture-${suffix}.example:app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: workerId, appId: app.id, agentId: agent.id, name: 'Fixture', slug: 'fixture' } });
  if (sessionId) await db.session.create({ data: { id: sessionId, workerId, userId, appId: app.id } });
}
