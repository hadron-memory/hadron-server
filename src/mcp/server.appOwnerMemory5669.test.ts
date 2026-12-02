import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { generateId } from '../lib/id.js';
import { createTestableMcpServer } from './server.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
let a: any, b: any, c: any, app: any, agent: any;
const ctx = (userId: string): Context => ({ db, userId, roles: [] }) as Context;
const client = (userId: string) => createTestableMcpServer({ userId, appId: app.id, signInCredential: true, roles: ['READER'], clientId: `user:${userId}` });
beforeEach(async () => {
  await cleanDb(db);
  a = await db.user.create({ data: { handle: 'owner5669' } });
  b = await db.user.create({ data: { handle: 'member5669' } });
  c = await db.user.create({ data: { handle: 'outsider5669' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'owner5669:agent', ownerUserId: a.id } });
  app = await db.app.create({ data: { id: generateId(), name: 'app', urn: 'owner5669:app', ownerUserId: a.id } });
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, b.id, 'member');
});
describe.each(['personal', 'private'] as const)('#5669 App-created %s memory', (memoryClass) => {
  it.each(['missing', 'revoked', 'expired'] as const)('each owner can list, read, select and write their own with subscription %s; others cannot', async (state) => {
    const make = async (user: any) => (resolvers.Mutation.createMemoryInApp as any)(null, { appRef: app.id, agentRef: agent.id, memoryClass }, ctx(user.id));
    const ma = await make(a), mb = await make(b);
    expect(await db.agentSubscription.count({ where: { agentId: agent.id } })).toBe(0);
    if (state !== 'missing') {
      for (const user of [a, b]) await db.agentSubscription.create({ data: {
        userId: user.id, agentId: agent.id, activatedAt: new Date(),
        ...(state === 'revoked' ? { revokedAt: new Date() } : { expiresAt: new Date(0) }),
      } });
    }
    for (const mem of [ma, mb]) await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'secret', name: 'secret', content: 'private sentinel' } });
    for (const [user, own, other] of [[a, ma, mb], [b, mb, ma]] as const) {
      const mcp = client(user.id);
      const ownUrn = `hrn:mem:${own.urn}`;
      expect(await mcp.callToolText('hadron_list_memories', {})).toContain(own.urn);
      expect(await mcp.callToolText('hadron_set_active_memory', { memoryUrn: ownUrn })).toContain(`Active memory set to: ${ownUrn}`);
      const node = `hrn:node:${own.urn}:probe`;
      expect(await mcp.callToolText('hadron_create_node', { urn: node, name: 'probe', content: 'sentinel' })).toContain('Node saved:');
      expect(await mcp.callToolText('hadron_get_node', { urn: node })).toContain('sentinel');
      const missingUrn = `${other.urn}-missing`;
      expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${other.urn}:secret` }))
        .toBe(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${missingUrn}:secret` }));
      expect(await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${other.urn}:intrusion`, name: 'intrusion' }))
        .toBe(await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${missingUrn}:intrusion`, name: 'intrusion' }));
      expect(await mcp.callToolText('hadron_set_active_memory', { memoryUrn: `hrn:mem:${other.urn}` }))
        .toBe(await mcp.callToolText('hadron_set_active_memory', { memoryUrn: `hrn:mem:${missingUrn}` }));
      expect(await mcp.callToolText('hadron_list_memories', {})).not.toContain(other.urn);
    }
    const outsiderList = await client(c.id).callToolText('hadron_list_memories', {});
    expect(outsiderList).not.toContain(ma.urn);
    expect(outsiderList).not.toContain(mb.urn);
  });
});
