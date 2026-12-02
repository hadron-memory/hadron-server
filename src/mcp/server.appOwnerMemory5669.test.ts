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

// #5885 row 9: `hadron_update_node_data` delegates to GraphQL `updateNodeData` with `...mcpDelegatedPrincipal(auth)`, which
// carries the CURRENT request binding. Removing that spread must reopen the direct-owner arm for a revoked, request-bound
// caller. Same node, App, user and credential in every case; only the request binding and the subscription change.
describe('#5885 hadron_update_node_data carries the request binding', () => {
  const setup = async () => {
    const mem = await (resolvers.Mutation.createMemoryInApp as any)(null, { appRef: app.id, agentRef: agent.id, memoryClass: 'personal' }, ctx(a.id));
    const node = await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'bound', name: 'bound', content: 'c', data: { k: 'before' } } });
    const subscription = await db.agentSubscription.create({ data: { userId: a.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, userId: a.id, agentId: agent.id, memoryId: mem.id } });
    return { mem, node, session, urn: `hrn:node:${mem.urn}:bound`, subscription };
  };
  const owner = (extra: Record<string, unknown> = {}) =>
    // an `hdr_user` key: apiKeyId is a field the tool sets itself, so the owner stays a verified direct owner even without the spread
    createTestableMcpServer({ userId: a.id, appId: app.id, apiKeyId: generateId(), roles: ['READER'], clientId: `user:${a.id}`, ...extra } as any);
  const state = async (nodeId: string) => ({
    data: (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).data,
    revisions: await db.nodeRevision.count({ where: { nodeId } }),
  });
  const update = (mcp: ReturnType<typeof owner>, urn: string, v: string) => mcp.callToolText('hadron_update_node_data', { nodeUrn: urn, data: { k: v } });

  it('direct-owner control (no binding), subscription revoked: the update is allowed', async () => {
    const { node, urn } = await setup();
    expect(await update(owner(), urn, 'direct')).toContain('Node data merged');
    expect((await state(node.id)).data).toEqual({ k: 'direct' });
  });

  it.each(['request-only bound session', 'request-refused'] as const)('%s, subscription revoked: refused, node data and revision unchanged', async (kind) => {
    const { node, urn, session } = await setup();
    const before = await state(node.id);
    const requestSession = kind === 'request-refused' ? { refused: true } : { sessionId: session.id, refused: false };
    const text = await update(owner({ requestSession }), urn, 'bound');
    expect(text).not.toContain('Node data merged');
    expect(await state(node.id)).toEqual(before);
  });

  it('request-only bound session, subscription LIVE: the same update is allowed (the refusal above is the subscription gate)', async () => {
    const { node, urn, session, subscription } = await setup();
    await db.agentSubscription.update({ where: { userId_agentId: { userId: subscription.userId, agentId: subscription.agentId } }, data: { revokedAt: null } });
    expect(await update(owner({ requestSession: { sessionId: session.id, refused: false } }), urn, 'live')).toContain('Node data merged');
    expect((await state(node.id)).data).toEqual({ k: 'live' });
  });
});
