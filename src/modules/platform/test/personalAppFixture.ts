/**
 * #5955 (F5): the fixture of a person who owns an App (#5077, cor:dmo:050:12), shared by
 * src/api/graphql/schema/resolvers.appRun.personalDoor5077.test.ts and resolvers.appRunFollowups5454.test.ts so the two
 * files can no longer drift apart. The person owns the App, its Agent (installed in it, with a served boot prompt) and the
 * App's own memory (class app), which holds one runnable entry node at loc `entry`.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import { serveAgentBootPrompt } from './servedBootPrompt.js';

export type PersonalApp = {
  user: { id: string };
  app: { id: string };
  agent: { id: string };
  memory: { id: string };
  /** The entry node's URN, `hrn:node:<handle>:flow:entry`. */
  entryUrn: string;
  entryId: string;
  handle: string;
};

/** A person `handle` with their own App, Agent and the App's own memory, and a runnable entry in it. */
export async function personalApp(db: PrismaClient, handle: string): Promise<PersonalApp> {
  const user = await db.user.create({ data: { handle } });
  const app = await db.app.create({ data: { name: `${handle} app`, urn: `${handle}:app`, ownerUserId: user.id } });
  const agent = await db.agent.create({ data: { name: `${handle} agent`, urn: `${handle}:agent`, ownerUserId: user.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const memory = await db.memory.create({ data: { name: `${handle} flow`, urn: `${handle}:flow`, class: 'app', appId: app.id, ownerUserId: user.id } });
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role: 'read-write' } });
  const entry = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, nodeType: 'task', content: 'Say ok.' } });
  return { user, app, agent, memory, entryUrn: `hrn:node:${handle}:flow:entry`, entryId: entry.id, handle };
}
