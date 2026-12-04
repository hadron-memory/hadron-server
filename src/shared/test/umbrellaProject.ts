/**
 * #5915 test fixture: every top-level task is a project (the marker is set at creation, cor:agt:050:01), and a project raises
 * no no-progress alarm. A task a scenario means to be an ORDINARY task sits under one umbrella project, as real work sits
 * under its project. The umbrella is `backlog`, so no stall rule ever evaluates it.
 */
import type { PrismaClient } from '../../generated/prisma/index.js';

export async function umbrellaProjectOf(db: PrismaClient, appId: string, ownerWorkerId: string, createdAt: Date): Promise<string> {
  return (await db.agentTask.create({ data: { appId, title: 'Umbrella', createdAt, ownerWorkerId, status: 'backlog' }, select: { id: true } })).id;
}
