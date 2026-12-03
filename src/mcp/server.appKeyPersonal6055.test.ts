/** #6055: a personal App key reads its owner's personal class, including shares, but never private or another user's unshared memory. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { generateId } from '../lib/id.js';
import { createTestableMcpServer } from './server.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
let owner: { id: string }, member: { id: string }, other: { id: string };
let app: { id: string }, agent: { id: string }, otherApp: { id: string }, orgApp: { id: string };
let own: { id: string; urn: string }, privateMem: { id: string; urn: string }, memberMem: { id: string; urn: string }, memberPrivate: { id: string; urn: string }, shared: { id: string; urn: string };
const userCtx = (userId: string): Context => ({ db, userId, roles: [] });
const keyCtx = (appId: string): Context => ({ db, appId, appKeyId: generateId(), roles: ['READER'] });
const client = (appId: string) => createTestableMcpServer({ appId, appKeyId: generateId(), roles: ['READER'], clientId: `app:${appId}` });
const make = (userId: string, memoryClass: 'personal' | 'private') => M.createMemoryInApp(null, { appRef: app.id, agentRef: agent.id, memoryClass }, userCtx(userId));
beforeEach(async () => {
  await cleanDb(db);
  owner = await db.user.create({ data: { handle: 'owner6055' } });
  member = await db.user.create({ data: { handle: 'member6055' } });
  other = await db.user.create({ data: { handle: 'other6055' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'owner6055:agent', ownerUserId: owner.id } });
  app = await db.app.create({ data: { id: generateId(), name: 'app', urn: 'owner6055:app', ownerUserId: owner.id } });
  otherApp = await db.app.create({ data: { id: generateId(), name: 'other', urn: 'other6055:app', ownerUserId: other.id } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org6055.example' } });
  orgApp = await db.app.create({ data: { id: generateId(), name: 'org app', urn: 'org6055.example:app', organizationId: org.id } });
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, member.id, 'member');
  own = await make(owner.id, 'personal');
  privateMem = await make(owner.id, 'private');
  memberMem = await make(member.id, 'personal');
  memberPrivate = await make(member.id, 'private');
  shared = await db.memory.create({ data: { id: generateId(), urn: 'member6055:shared', name: 'shared', class: 'personal', userId: member.id, ownerUserId: member.id } });
  await db.memoryShare.create({ data: { memoryId: shared.id, grantorId: member.id, granteeId: owner.id, role: 'reader' } });
  for (const mem of [own, shared]) await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'probe', name: 'probe', content: 'sentinel6055' } });
});
describe('#6055 personal App key reads', () => {
  it('GraphQL reads owner personal by id', async () => expect((await Q.memory(null, { ref: own.id }, keyCtx(app.id)))?.id).toBe(own.id));
  it('GraphQL reads owner personal by URN', async () => expect((await Q.memory(null, { ref: `hrn:mem:${own.urn}` }, keyCtx(app.id)))?.id).toBe(own.id));
  it('GraphQL lists owner personal', async () => expect((await Q.memories(null, {}, keyCtx(app.id))).items.map((m: { id: string }) => m.id)).toContain(own.id));
  it('GraphQL reads the owner personal node', async () => expect((await Q.node(null, { ref: 'probe', memoryRef: own.id }, keyCtx(app.id)))?.content).toBe('sentinel6055'));
  it('GraphQL reads a personal share to the owner', async () => expect((await Q.memory(null, { ref: shared.id }, keyCtx(app.id)))?.id).toBe(shared.id));
  it('GraphQL reads a node in a personal share', async () => expect((await Q.node(null, { ref: 'probe', memoryRef: shared.id }, keyCtx(app.id)))?.content).toBe('sentinel6055'));
  it('GraphQL conceals private, member and different-owner cases', async () => {
    expect(await Q.memory(null, { ref: privateMem.id }, keyCtx(app.id))).toBeNull();
    expect(await Q.memory(null, { ref: memberMem.id }, keyCtx(app.id))).toBeNull();
    expect(await Q.memory(null, { ref: memberPrivate.id }, keyCtx(app.id))).toBeNull();
    expect(await Q.memory(null, { ref: own.id }, keyCtx(orgApp.id))).toBeNull();
    expect(await Q.memory(null, { ref: own.id }, keyCtx(otherApp.id))).toBeNull();
  });
  it.each(['own', 'shared'] as const)('MCP lists %s personal memory', async (which) => {
    expect(await client(app.id).callToolText('hadron_list_memories', {})).toContain((which === 'own' ? own : shared).urn);
  });
  it.each(['own', 'shared'] as const)('MCP reads node in %s personal memory', async (which) => {
    const mem = which === 'own' ? own : shared;
    expect(await client(app.id).callToolText('hadron_get_node', { urn: `hrn:node:${mem.urn}:probe` })).toContain('sentinel6055');
  });
  it('MCP lists neither private nor member memory', async () => {
    const listed = await client(app.id).callToolText('hadron_list_memories', {});
    expect(listed).not.toContain(privateMem.urn);
    expect(listed).not.toContain(memberMem.urn);
    expect(listed).not.toContain(memberPrivate.urn);
    expect(await client(orgApp.id).callToolText('hadron_list_memories', {})).not.toContain(own.urn);
    expect(await client(otherApp.id).callToolText('hadron_list_memories', {})).not.toContain(own.urn);
  });
});
