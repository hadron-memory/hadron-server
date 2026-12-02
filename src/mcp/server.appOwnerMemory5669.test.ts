import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { generateId } from '../lib/id.js';
import { createTestableMcpServer } from './server.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

// #5669, restructured by #5807: one test per owner identity, memory class and subscription state, so a failure's name says which
// of the 18 cells broke. The six class/state cases and the two owner/member identities of the earlier loop are all kept (12
// cells), and the outsider control is now one cell per class/state (6).
type Person = { id: string; handle: string | null };
type AppMemory = { id: string; urn: string };
type MemoryClass = 'personal' | 'private';
type SubscriptionState = 'missing' | 'revoked' | 'expired';
type Identity = 'owner' | 'member';

let owner: Person, member: Person, outsider: Person;
let app: { id: string };
let agent: { id: string };

const ctx = (userId: string): Context => ({ db, userId, roles: [] }) as Context;
const client = (userId: string) => createTestableMcpServer({ userId, appId: app.id, signInCredential: true, roles: ['READER'], clientId: `user:${userId}` });
const createAppMemory = (user: Person, memoryClass: MemoryClass): Promise<AppMemory> =>
  (resolvers.Mutation.createMemoryInApp as unknown as (...a: unknown[]) => Promise<AppMemory>)(null, { appRef: app.id, agentRef: agent.id, memoryClass }, ctx(user.id));

beforeEach(async () => {
  await cleanDb(db);
  owner = await db.user.create({ data: { handle: 'owner5669' } });
  member = await db.user.create({ data: { handle: 'member5669' } });
  outsider = await db.user.create({ data: { handle: 'outsider5669' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'owner5669:agent', ownerUserId: owner.id } });
  app = await db.app.create({ data: { id: generateId(), name: 'app', urn: 'owner5669:app', ownerUserId: owner.id } });
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, member.id, 'member');
});

describe.each(['personal', 'private'] as const)('#5669 App-created %s memory', (memoryClass) => {
  describe.each(['missing', 'revoked', 'expired'] as const)('with subscription %s', (state: SubscriptionState) => {
    let memories: Record<Identity, AppMemory>;
    beforeEach(async () => {
      memories = { owner: await createAppMemory(owner, memoryClass), member: await createAppMemory(member, memoryClass) };
      expect(await db.agentSubscription.count({ where: { agentId: agent.id } })).toBe(0);
      if (state !== 'missing') {
        for (const user of [owner, member]) {
          await db.agentSubscription.create({ data: {
            userId: user.id, agentId: agent.id, activatedAt: new Date(),
            ...(state === 'revoked' ? { revokedAt: new Date() } : { expiresAt: new Date(0) }),
          } });
        }
      }
      for (const mem of Object.values(memories)) {
        await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'secret', name: 'secret', content: 'private sentinel' } });
      }
    });

    it.each(['owner', 'member'] as const)(`the %s can list, read, select and write their own ${memoryClass} memory; the other's is indistinguishable from a missing one`, async (who) => {
      const user = who === 'owner' ? owner : member;
      const own = memories[who];
      const other = memories[who === 'owner' ? 'member' : 'owner'];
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
    });

    it('the outsider lists neither', async () => {
      const outsiderList = await client(outsider.id).callToolText('hadron_list_memories', {});
      expect(outsiderList).not.toContain(memories.owner.urn);
      expect(outsiderList).not.toContain(memories.member.urn);
    });
  });
});
