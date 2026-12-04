/** #6055: a personal App key reads its owner's personal class, including shares, but never private or another user's unshared memory. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { personalAppKeyReadIds } from '../lib/auth/personalAppKeyRead.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
let owner: { id: string }, member: { id: string }, other: { id: string };
let orgId: string;
let app: { id: string }, agent: { id: string }, otherApp: { id: string }, orgApp: { id: string };
let own: { id: string; urn: string }, privateMem: { id: string; urn: string }, memberMem: { id: string; urn: string }, memberPrivate: { id: string; urn: string }, unshared: { id: string; urn: string }, shared: { id: string; urn: string };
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
  orgId = org.id;
  orgApp = await db.app.create({ data: { id: generateId(), name: 'org app', urn: 'org6055.example:app', organizationId: org.id } });
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, member.id, 'member');
  own = await make(owner.id, 'personal');
  privateMem = await make(owner.id, 'private');
  memberMem = await make(member.id, 'personal');
  memberPrivate = await make(member.id, 'private');
  unshared = await db.memory.create({ data: { id: generateId(), urn: 'other6055:unshared', name: 'unshared', class: 'personal', userId: other.id, ownerUserId: other.id } });
  shared = await db.memory.create({ data: { id: generateId(), urn: 'member6055:shared', name: 'shared', class: 'personal', userId: member.id, ownerUserId: member.id } });
  await db.memoryShare.create({ data: { memoryId: shared.id, grantorId: member.id, granteeId: owner.id, role: 'reader' } });
  for (const mem of [own, shared, privateMem, memberMem, memberPrivate, unshared]) await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'probe', name: 'probe', content: 'sentinel6055' } });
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
    expect(await Q.memory(null, { ref: unshared.id }, keyCtx(app.id))).toBeNull();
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
    expect(listed).not.toContain(unshared.urn);
    expect(await client(orgApp.id).callToolText('hadron_list_memories', {})).not.toContain(own.urn);
    expect(await client(otherApp.id).callToolText('hadron_list_memories', {})).not.toContain(own.urn);
  });
  it('the read-only reach never permits writing', async () => {
    const result = await client(app.id).callToolText('hadron_create_node', { urn: `hrn:node:${own.urn}:intrusion`, name: 'intrusion' });
    expect(result).not.toContain('Node saved:');
    expect(await db.node.count({ where: { memoryId: own.id, loc: 'intrusion' } })).toBe(0);
  });
  it('GraphQL and MCP write doors refuse the new personal read reach', async () => {
    const node = await db.node.findFirstOrThrow({ where: { memoryId: own.id, loc: 'probe' } });
    const ctx = keyCtx(app.id);
    for (const action of [
      () => M.createNode(null, { input: { memoryRef: own.id, loc: 'forbidden', name: 'forbidden' } }, ctx),
      () => M.updateNode(null, { input: { ref: node.id, content: 'changed' } }, ctx),
      () => M.deleteNode(null, { nodeRef: node.id }, ctx),
      () => M.updateMemory(null, { ref: own.id, name: 'changed' }, ctx),
      () => M.createMemoryShare(null, { memoryRef: own.id, granteeRef: other.id, role: 'reader' }, ctx),
      () => M.attachMemoryToApp(null, { memoryRef: own.id, appRef: app.id }, ctx),
    ]) await expect(action()).rejects.toThrow();
    const mcp = client(app.id);
    await mcp.callToolText('hadron_update_node', { urn: `hrn:node:${own.urn}:probe`, content: 'changed' });
    await mcp.callToolText('hadron_delete_node', { urn: `hrn:node:${own.urn}:probe` });
    await mcp.callToolText('hadron_move_node', { urn: `hrn:node:${own.urn}:probe`, targetUrn: `hrn:node:${own.urn}:moved` });
    const after = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(after.content).toBe('sentinel6055');
    expect(after.deletedAt).toBeNull();
    expect(after.loc).toBe('probe');
    expect(await db.memoryShare.count({ where: { memoryId: own.id } })).toBe(0);
    expect(await db.appMemoryLink.count({ where: { memoryId: own.id, appId: app.id } })).toBe(0);
    expect(await db.node.count({ where: { memoryId: own.id, loc: 'forbidden' } })).toBe(0);
    expect((await db.memory.findUniqueOrThrow({ where: { id: own.id } })).name).not.toBe('changed');
  });

  it('a refused session binding does not fall back to the owner', async () => {
    expect(await Q.memory(null, { ref: own.id }, { ...keyCtx(app.id), sessionBindingRefused: true })).toBeNull();
  });
  it('the personal-key judge rejects real session and impersonation shapes', async () => {
    const key = keyCtx(app.id);
    expect(await personalAppKeyReadIds(db, key, own.id)).toContain(own.id);
    for (const extra of [
      { sessionBindingRefused: true },
      { sessionId: 'bound-session' },
      { requestSession: { refused: true } },
      { requestSession: { refused: false, sessionId: 'bound-session' } },
      { impersonation: { orgId: 'org' } as never },
    ]) {
      expect(await personalAppKeyReadIds(db, { ...key, ...extra }, own.id)).toEqual([]);
    }
  });

  it.each(['deletedAt', 'uninstalledAt'] as const)('a %s App cannot grant owner reach', async (field) => {
    await db.app.update({ where: { id: app.id }, data: { [field]: new Date() } });
    expect(await personalAppKeyReadIds(db, keyCtx(app.id), own.id)).toEqual([]);
    expect(await Q.memory(null, { ref: own.id }, keyCtx(app.id))).toBeNull();
    const mcp = client(app.id);
    expect(await mcp.callToolText('hadron_list_memories', {})).not.toContain(own.urn);
    expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${own.urn}:probe` })).not.toContain('sentinel6055');
  });

  it('the share arm never adds a non-personal memory to the accessible ids', async () => {
    const mem = await db.memory.create({ data: { id: generateId(), urn: 'member6055:knowledge', name: 'knowledge', class: 'knowledge', ownerUserId: member.id } });
    await db.memoryShare.create({ data: { memoryId: mem.id, grantorId: member.id, granteeId: owner.id, role: 'reader' } });
    expect(await personalAppKeyReadIds(db, keyCtx(app.id))).not.toContain(mem.id);
  });

  it.each(['owned', 'shared'] as const)('a deleted %s memory immediately leaves personal key reach', async (which) => {
    const mem = which === 'owned' ? own : shared;
    await db.memory.update({ where: { id: mem.id }, data: { deletedAt: new Date() } });
    expect(await personalAppKeyReadIds(db, keyCtx(app.id))).not.toContain(mem.id);
    expect(await Q.memory(null, { ref: mem.id }, keyCtx(app.id))).toBeNull();
  });

  it('revoking the share removes its read reach', async () => {
    await db.memoryShare.delete({ where: { memoryId_granteeId: { memoryId: shared.id, granteeId: owner.id } } });
    expect(await Q.memory(null, { ref: shared.id }, keyCtx(app.id))).toBeNull();
    expect(await client(app.id).callToolText('hadron_list_memories', {})).not.toContain(shared.urn);
  });

  it('MCP can list and find nodes in both readable personal memories', async () => {
    const mcp = client(app.id);
    for (const mem of [own, shared]) {
      expect(await mcp.callToolText('hadron_list_nodes', { memoryUrn: `hrn:mem:${mem.urn}` })).toContain('probe');
      expect(await mcp.callToolText('hadron_find_nodes', { memoryUrn: `hrn:mem:${mem.urn}`, query: 'probe' })).toContain('probe');
    }
  });

  it('other keys and member/private nodes remain hidden through MCP', async () => {
    for (const [appId, mem] of [[app.id, privateMem], [app.id, memberMem], [app.id, memberPrivate], [otherApp.id, own], [orgApp.id, own]] as const) {
      const mcp = client(appId);
      expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${mem.urn}:probe` })).not.toContain('sentinel6055');
      expect(await mcp.callToolText('hadron_list_memories', {})).not.toContain(mem.urn);
    }
  });

  it('an owner retains their own org-set personal memory without org membership', async () => {
    const mem = await db.memory.create({ data: { id: generateId(), urn: 'org6055.example:owner-personal', name: 'owner personal', class: 'personal', userId: owner.id, organizationId: orgId } });
    expect((await Q.memory(null, { ref: mem.id }, userCtx(owner.id)))?.id).toBe(mem.id);
    expect((await Q.memory(null, { ref: mem.id }, keyCtx(app.id)))?.id).toBe(mem.id);
    expect(await client(app.id).callToolText('hadron_list_memories', {})).toContain(mem.urn);
  });

  it('an org-set share requires the App owner to remain an active org member', async () => {
    const mem = await db.memory.create({ data: { id: generateId(), urn: 'org6055.example:shared', name: 'org shared', class: 'personal', userId: member.id, organizationId: orgId } });
    await db.memoryShare.create({ data: { memoryId: mem.id, grantorId: member.id, granteeId: owner.id, role: 'reader' } });
    expect(await Q.memory(null, { ref: mem.id }, keyCtx(app.id))).toBeNull();
    await db.orgMember.create({ data: { organizationId: orgId, userId: owner.id, role: 'READER' } });
    expect((await Q.memory(null, { ref: mem.id }, keyCtx(app.id)))?.id).toBe(mem.id);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: owner.id } }, data: { deletedAt: new Date() } });
    expect(await Q.memory(null, { ref: mem.id }, keyCtx(app.id))).toBeNull();
  });

  it.each(['refused', 'bound'] as const)('MCP request-local %s session never inherits owner reach', async (kind) => {
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, userId: member.id, memoryId: memberMem.id } });
    const requestSession = kind === 'refused' ? { refused: true } : { refused: false, sessionId: session.id };
    const mcp = createTestableMcpServer({ appId: app.id, appKeyId: generateId(), roles: ['READER'], clientId: `app:${app.id}`, requestSession });
    expect(await mcp.callToolText('hadron_list_memories', {})).not.toContain(own.urn);
    expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${own.urn}:probe` })).not.toContain('sentinel6055');
  });

  it('a personal App key is scoped to its App plus free-standing owner and shared memories', async () => {
    const secondApp = await db.app.create({ data: { id: generateId(), name: 'second', urn: 'owner6055:second', ownerUserId: owner.id } });
    await createDbAppAgent(db, secondApp.id, agent.id);
    await createDbAppMember(db, secondApp.id, member.id, 'member');
    const makeInSecond = (userId: string) => M.createMemoryInApp(null, { appRef: secondApp.id, agentRef: agent.id, memoryClass: 'personal' }, userCtx(userId));
    const ownerInSecond = await makeInSecond(owner.id);
    const sharedInSecond = await makeInSecond(member.id);
    await db.memoryShare.create({ data: { memoryId: sharedInSecond.id, grantorId: member.id, granteeId: owner.id, role: 'reader' } });
    const freeOwned = await db.memory.create({ data: { id: generateId(), urn: 'owner6055:free-personal', name: 'free personal', class: 'personal', userId: owner.id, ownerUserId: owner.id } });
    await db.memoryShare.create({ data: { memoryId: memberMem.id, grantorId: member.id, granteeId: owner.id, role: 'reader' } });
    const otherAgent = await db.agent.create({ data: { id: generateId(), name: 'uninstalled', urn: 'owner6055:uninstalled', ownerUserId: owner.id } });
    const legacy = (agentId: string, slug: string) => db.memory.create({ data: { id: generateId(), urn: `owner6055:${slug}`, name: slug, class: 'personal', userId: owner.id, ownerUserId: owner.id, userMemoryOfAgentId: agentId } });
    const legacyInstalled = await legacy(agent.id, 'legacy-installed');
    const legacyOther = await legacy(otherAgent.id, 'legacy-other');
    for (const mem of [ownerInSecond, sharedInSecond, freeOwned, legacyInstalled, legacyOther]) await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'scope-probe', name: 'scope-probe', content: 'scope-sentinel' } });
    const ctx = keyCtx(app.id);
    const mcp = client(app.id);
    const gqlIds = (await Q.memories(null, {}, ctx)).items.map((m: { id: string }) => m.id);
    const listed = await mcp.callToolText('hadron_list_memories', {});
    for (const mem of [ownerInSecond, sharedInSecond, legacyOther]) {
      expect(await Q.memory(null, { ref: mem.id }, ctx)).toBeNull();
      expect(await Q.memory(null, { ref: `hrn:mem:${mem.urn}` }, ctx)).toBeNull();
      expect(gqlIds).not.toContain(mem.id);
      await expect(Q.node(null, { ref: 'scope-probe', memoryRef: mem.id }, ctx)).rejects.toThrow('MEMORY_NOT_FOUND');
      expect(listed).not.toContain(mem.urn);
      expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${mem.urn}:scope-probe` })).not.toContain('scope-sentinel');
      expect(await mcp.callToolText('hadron_list_nodes', { memoryUrn: `hrn:mem:${mem.urn}` })).not.toContain('scope-probe');
      expect(await mcp.callToolText('hadron_find_nodes', { memoryUrn: `hrn:mem:${mem.urn}`, query: 'scope-probe' })).not.toContain('scope-sentinel');
    }
    for (const mem of [own, memberMem, shared, freeOwned, legacyInstalled]) {
      expect((await Q.memory(null, { ref: mem.id }, ctx))?.id).toBe(mem.id);
      expect(gqlIds).toContain(mem.id);
      expect(listed).toContain(mem.urn);
    }
    expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${freeOwned.urn}:scope-probe` })).toContain('scope-sentinel');
  });

  it('a third person’s unshared personal memory stays hidden on both surfaces', async () => {
    expect(await Q.memory(null, { ref: unshared.id }, keyCtx(app.id))).toBeNull();
    expect(await client(app.id).callToolText('hadron_list_memories', {})).not.toContain(unshared.urn);
  });

  it('a key bound to a member session cannot inherit the owner personal reach', async () => {
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, userId: member.id, memoryId: memberMem.id } });
    const bound = { ...keyCtx(app.id), sessionId: session.id };
    expect(await Q.memory(null, { ref: own.id }, bound)).toBeNull();
    expect(await Q.memory(null, { ref: shared.id }, bound)).toBeNull();
  });

  it('an appId without an authenticated App key does not gain owner reach', async () => {
    expect(await Q.memory(null, { ref: own.id }, { db, appId: app.id, roles: [] })).toBeNull();
  });

  it.each(['org App', 'member personal', 'member private', 'owner private', 'unshared personal', 'different user key'] as const)(
    '%s is concealed on GraphQL and MCP point, list, and node reads', async (scenario) => {
      const [appId, mem]: [string, { id: string; urn: string }] = scenario === 'org App' ? [orgApp.id, own]
        : scenario === 'member personal' ? [app.id, memberMem]
        : scenario === 'member private' ? [app.id, memberPrivate]
        : scenario === 'owner private' ? [app.id, privateMem]
        : scenario === 'unshared personal' ? [app.id, unshared] : [otherApp.id, own];
      const ctx = keyCtx(appId);
      expect(await Q.memory(null, { ref: mem.id }, ctx)).toBeNull();
      expect(await Q.memory(null, { ref: `hrn:mem:${mem.urn}` }, ctx)).toBeNull();
      expect((await Q.memories(null, {}, ctx)).items.map((m: { id: string }) => m.id)).not.toContain(mem.id);
      const node = await db.node.findFirstOrThrow({ where: { memoryId: mem.id, loc: 'probe' }, select: { id: true } });
      expect(await Q.node(null, { ref: node.id }, ctx)).toBeNull();
      const mcp = client(appId);
      expect(await mcp.callToolText('hadron_list_memories', {})).not.toContain(mem.urn);
      expect(await mcp.callToolText('hadron_get_node', { urn: `hrn:node:${mem.urn}:probe` })).not.toContain('sentinel6055');
      expect(await mcp.callToolText('hadron_list_nodes', { memoryUrn: `hrn:mem:${mem.urn}` })).not.toContain('probe');
      expect(await mcp.callToolText('hadron_find_nodes', { memoryUrn: `hrn:mem:${mem.urn}`, query: 'probe' })).not.toContain('sentinel6055');
    },
  );

  it('GraphQL list filters and pagination constrain the personal-key fold', async () => {
    const ctx = keyCtx(app.id);
    const ids = (page: { items: Array<{ id: string }> }) => page.items.map(m => m.id);
    for (const filter of [{ memoryClasses: ['knowledge'] }, { visibility: 'PUBLIC' }, { sharedWithMe: true }, { ownedByMe: true }]) {
      const page = await Q.memories(null, { filter }, ctx);
      expect(ids(page)).not.toContain(own.id);
      expect(ids(page)).not.toContain(shared.id);
    }
    const all = await Q.memories(null, { filter: { memoryClasses: ['personal'] } }, ctx);
    expect(ids(all)).toEqual(expect.arrayContaining([own.id, shared.id]));
    const first = await Q.memories(null, { filter: { memoryClasses: ['personal'] }, limit: 1, offset: 0 }, ctx);
    const second = await Q.memories(null, { filter: { memoryClasses: ['personal'] }, limit: 1, offset: 1 }, ctx);
    expect(first.total).toBe(all.total);
    expect(second.total).toBe(all.total);
    expect([...ids(first), ...ids(second)]).toEqual(ids(all).slice(0, 2));
  });

  it('a share to the App owner is reachable by GraphQL URN and appears in the list', async () => {
    const ctx = keyCtx(app.id);
    expect((await Q.memory(null, { ref: `hrn:mem:${shared.urn}` }, ctx))?.id).toBe(shared.id);
    expect((await Q.memories(null, {}, ctx)).items.map((m: { id: string }) => m.id)).toContain(shared.id);
  });

});
