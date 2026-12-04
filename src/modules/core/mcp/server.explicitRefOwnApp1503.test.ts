/**
 * #1503, Holger's ruling (c) of 2026-10-01: an explicit reference to the
 * caller's OWN personal/private memory that belongs to App A, made while App B
 * is selected, is evaluated as App A. An explicit reference outranks the
 * selection (`cor:acl:020:01`). #5669 removes the direct owner's subscription
 * and App-selectability requirements, so:
 *
 * - the owner can read and write it by naming it, and every MCP surface agrees
 *   (before the fix `hadron_replace_text` wrote through GraphQL's #1500
 *   shortcut while `hadron_update_node` and `hadron_get_node` refused);
 * - unscoped listings and inferred traversals (stored edges, linked task refs)
 *   stay with the selected App; a named parentRel is an explicit reference;
 * - the owner can explicitly reach it without membership or a live App;
 * - a bound session, an impersonation, an AppRun, a pure App key and a
 *   platform OWNER get nothing from it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { mintUserApiKey, type AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';
import { deriveEdgeLoc } from '../lib/edgeLoc.js';
import { canReadMemory, canWriteToMemory, EXPLICIT_REF, filterReadableMemoryIds } from './access-control.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let org: { id: string };
let owner: { id: string };
let admin: { id: string };
let appA: { id: string };
let appB: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-1503', urn: 'org-1503.example' } });
  owner = await db.user.create({ data: { githubId: 150301, githubUsername: 'owner-1503', roles: ['READER'] } });
  admin = await db.user.create({ data: { githubId: 150302, githubUsername: 'admin-1503', roles: ['OWNER'] } });
  for (const u of [owner, admin]) {
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'ADMIN' } });
  }
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: 'org-1503.example:app-a' } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: 'org-1503.example:app-b' } });
  // The owner could select either App.
  for (const app of [appA, appB]) {
    await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'owner' } });
  }
});

/** The owner's personal/private memory in App A (with an active subscription to its Agent), holding one node. */
async function ownedAppAMemory(memoryClass: 'personal' | 'private') {
  const ownerCtx: Context = { db, userId: owner.id, roles: ['READER'] };
  const mem = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: `${memoryClass}-1503`, memoryClass } as never, ownerCtx);
  const agent = await db.agent.create({ data: {
    id: generateId(), organizationId: org.id, urn: `org-1503.example:${memoryClass}-agent`, name: `${memoryClass} agent`,
    type: 'CHATBOT', surfaces: ['api'],
  } });
  await db.memory.update({ where: { id: mem.id }, data: { appId: appA.id, userMemoryOfAgentId: agent.id } });
  await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date() } });
  const node = await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'sentinel', name: 'sentinel', content: 'cat sentinel' } });
  return { mem, agent, node, urn: `hrn:node:${mem.urn}:sentinel`, memUrn: `hrn:mem:${mem.urn}` };
}

const userSelecting = (userId: string, appId: string, extra: Partial<AuthContext> = {}): AuthContext => ({
  userId, appId, signInCredential: true, roles: userId === admin.id ? ['OWNER'] : ['READER'], clientId: `user:${userId}`, ...extra,
});
const content = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).content;

it('a direct sign-in can use delegated MCP writes after its personal subscription is revoked', async () => {
  const { mem, agent, node, urn } = await ownedAppAMemory('personal');
  await db.agentSubscription.update({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } }, data: { revokedAt: new Date() } });
  const mcp = createTestableMcpServer(userSelecting(owner.id, appA.id));
  const replaced = await mcp.callToolText('hadron_replace_text', { oldText: 'cat', newText: 'dog', nodeUrns: [urn], fields: ['content'] });
  expect(replaced).not.toMatch(/forbidden|not found|denied/i);
  expect(await content(node.id)).toBe('dog sentinel');
  const comment = await mcp.callToolText('hadron_create_comment', { targetRef: urn, body: 'owner comment' });
  expect(comment).not.toMatch(/forbidden|not found|denied/i);
  expect(await db.node.count({ where: { nodeType: 'comment', memoryId: node.memoryId } })).toBe(1);
  const assetId = generateId();
  await db.asset.create({ data: { id: assetId, memoryId: mem.id, filename: 'f.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: `k-${assetId}`, scanStatus: 'CLEAN' } });
  await mcp.callToolText('hadron_set_asset_public_link', { asset: assetId, enabled: true });
  expect((await db.asset.findUniqueOrThrow({ where: { id: assetId } })).publicLinkEnabled).toBe(true);
});

it.each([
  ['session', { sessionId: 'bound' }],
  ['request session', { requestSession: { sessionId: 'bound', refused: false } }],
  ['request refusal', { requestSession: { refused: true } }],
  ['binding refusal', { sessionBindingRefused: true }],
] as const)('delegated MCP writes reject a %s after subscription revocation', async (_label, binding) => {
  const { mem, agent, urn } = await ownedAppAMemory('personal');
  await db.agentSubscription.update({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } }, data: { revokedAt: new Date() } });
  const assetId = generateId();
  await db.asset.create({ data: { id: assetId, memoryId: mem.id, filename: 'f.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: `k-${assetId}`, scanStatus: 'CLEAN' } });
  const { userApiKey } = await mintUserApiKey(db, { userId: owner.id, createdBy: owner.id, label: 'owner key', issuedVia: 'portal' });
  const mcp = createTestableMcpServer(userSelecting(owner.id, appA.id, { ...binding, signInCredential: undefined, apiKeyId: userApiKey.id }));
  await mcp.callToolText('hadron_create_comment', { targetRef: urn, body: 'not allowed' });
  await mcp.callToolText('hadron_set_asset_public_link', { asset: assetId, enabled: true });
  expect(await db.node.count({ where: { nodeType: 'comment', memoryId: mem.id } })).toBe(0);
  expect((await db.asset.findUniqueOrThrow({ where: { id: assetId } })).publicLinkEnabled).toBe(false);
});

/** Both write tools try; returns the node's content afterwards. */
async function tryBothWrites(auth: AuthContext, urn: string, nodeId: string): Promise<string | null> {
  const mcp = createTestableMcpServer(auth);
  await mcp.callToolText('hadron_update_node', { urn, content: 'update_node wrote' });
  await mcp.callToolText('hadron_replace_text', { oldText: 'cat', newText: 'replace_text', nodeUrns: [urn], fields: ['content'] });
  return content(nodeId);
}

describe.each(['personal', 'private'] as const)('#1503 (c): own %s memory in App A, App B selected', (memoryClass) => {
  it('an explicit reference is evaluated as App A: every read and write surface agrees', async () => {
    const { mem, node, urn, memUrn } = await ownedAppAMemory(memoryClass);
    const mcp = createTestableMcpServer(userSelecting(owner.id, appB.id));

    expect(await mcp.callToolText('hadron_get_node', { urn })).toContain('cat sentinel');
    expect(await mcp.callToolText('hadron_get_nodes', { refs: [urn] })).toContain('returned 1 node');
    expect(await mcp.callToolText('hadron_list_nodes', { memoryUrn: memUrn })).toContain(`${mem.urn}:sentinel`);
    expect(await mcp.callToolText('hadron_find_nodes', { query: 'sentinel', memoryUrn: memUrn } as never)).toContain('Found 1 node');

    const updated = await mcp.callToolText('hadron_update_node', { urn, content: 'dog sentinel' });
    expect(updated).not.toMatch(/forbidden|not found|denied/i);
    expect(await content(node.id)).toBe('dog sentinel');

    await mcp.callToolText('hadron_replace_text', { oldText: 'dog', newText: 'cow', nodeUrns: [urn], fields: ['content'] });
    expect(await content(node.id)).toBe('cow sentinel');
  });

  it('an inferred run dependency stays with the selected App: run_action under App B does not inline the App-A memory (Anne P1)', async () => {
    const { node: target, urn: targetUrn } = await ownedAppAMemory(memoryClass);
    // An org-readable runnable node whose edge points at the owner's App-A memory.
    const ownerCtx: Context = { db, userId: owner.id, roles: ['READER'] };
    const open = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: `open-${memoryClass}-1503` } as never, ownerCtx);
    const runner = await db.node.create({ data: {
      id: generateId(), memoryId: open.id, loc: 'tasks:run-me', name: 'Run me', nodeType: 'info',
      content: 'the runnable body', isRunnable: true, tags: [],
    } });
    await db.edge.create({ data: {
      id: generateId(), memoryId: open.id, sourceId: runner.id, targetId: target.id,
      loc: deriveEdgeLoc(runner.loc, 'depends-on', 'sentinel'), name: 'depends-on',
    } });
    const underB = createTestableMcpServer(userSelecting(owner.id, appB.id));
    const ran = await underB.callToolText('hadron_run_action', { urn: `hrn:node:${open.urn}:tasks:run-me` });
    expect(ran).toContain('the runnable body');
    expect(ran).not.toContain('cat sentinel');
    // Positive control: naming the App-A node explicitly still works under App B.
    expect(await underB.callToolText('hadron_get_node', { urn: targetUrn })).toContain('cat sentinel');
  });

  it('a listing stays with the selected App: hadron_list_memories under App B omits it, under App A shows it', async () => {
    const { mem } = await ownedAppAMemory(memoryClass);
    const underB = await createTestableMcpServer(userSelecting(owner.id, appB.id)).callToolText('hadron_list_memories', {});
    expect(underB).not.toContain(mem.urn);
    const underA = await createTestableMcpServer(userSelecting(owner.id, appA.id)).callToolText('hadron_list_memories', {});
    expect(underA).toContain(mem.urn);
  });

  it('discovery stays with the selected App: the batch gate and an unscoped hadron_list_nodes omit it', async () => {
    const { mem } = await ownedAppAMemory(memoryClass);
    const auth = userSelecting(owner.id, appB.id);
    expect([...await filterReadableMemoryIds(db, auth, [mem.id])]).toEqual([]);
    expect([...await filterReadableMemoryIds(db, userSelecting(owner.id, appA.id), [mem.id])]).toEqual([mem.id]);
    const browse = await createTestableMcpServer(auth).callToolText('hadron_list_nodes', {});
    expect(browse).not.toContain(`${mem.urn}:sentinel`);
  });

  it('substitution is opt-in at the gates: only an explicit reference is evaluated as App A', async () => {
    const { mem } = await ownedAppAMemory(memoryClass);
    const auth = userSelecting(owner.id, appB.id);
    expect(await canReadMemory(db, auth, mem.id, EXPLICIT_REF)).toBe(true);
    expect(await canWriteToMemory(db, auth, mem.id, EXPLICIT_REF)).toBe(true);
    // The default is the selected App, so a traversal or listing that omits
    // the option fails closed.
    expect(await canReadMemory(db, auth, mem.id)).toBe(false);
    expect(await canWriteToMemory(db, auth, mem.id)).toBe(false);
  });

  it('a traversal stays with the selected App: a task link into App A renders as restricted in get_node and get_nodes alike', async () => {
    const { node: task } = await ownedAppAMemory(memoryClass);
    // A source node in the owner's App-B personal memory, authored by the App-A task.
    const ownerCtx: Context = { db, userId: owner.id, roles: ['READER'] };
    const memB = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: `${memoryClass}-b-1503`, memoryClass } as never, ownerCtx);
    const agentB = await db.agent.create({ data: {
      id: generateId(), organizationId: org.id, urn: `org-1503.example:${memoryClass}-agent-b`, name: 'agent b',
      type: 'CHATBOT', surfaces: ['api'],
    } });
    await db.memory.update({ where: { id: memB.id }, data: { appId: appB.id, userMemoryOfAgentId: agentB.id } });
    await db.agentSubscription.create({ data: { userId: owner.id, agentId: agentB.id, activatedAt: new Date() } });
    await db.node.create({ data: {
      id: generateId(), memoryId: memB.id, loc: 'authored', name: 'authored', content: 'by a task',
      authorshipKind: 'TASK', authoredByTask: task.id, authoredByRevision: 1, authoredAt: new Date(),
    } as never });
    const mcp = createTestableMcpServer(userSelecting(owner.id, appB.id));
    const urn = `hrn:node:${memB.urn}:authored`;
    expect(await mcp.callToolText('hadron_get_node', { urn })).toContain('Authored by task: restricted');
    expect(await mcp.callToolText('hadron_get_nodes', { refs: [urn] })).toContain('Authored by task: restricted');
  });

  it('REACHED when the owner has no AppMember row: both write tools and the read agree', async () => {
    const { node, urn } = await ownedAppAMemory(memoryClass);
    await db.appMember.delete({ where: { appId_userId: { appId: appA.id, userId: owner.id } } });
    expect(await createTestableMcpServer(userSelecting(owner.id, appB.id)).callToolText('hadron_get_node', { urn }))
      .toContain('cat sentinel');
    expect(await tryBothWrites(userSelecting(owner.id, appB.id), urn, node.id)).toBe('update_node wrote');
  });

  it('REACHED when App A is uninstalled', async () => {
    const { node, urn } = await ownedAppAMemory(memoryClass);
    await db.app.update({ where: { id: appA.id }, data: { uninstalledAt: new Date() } });
    expect(await tryBothWrites(userSelecting(owner.id, appB.id), urn, node.id)).toBe('update_node wrote');
  });

  it('REACHED when the subscription to App A\'s Agent is revoked', async () => {
    const { agent, node, urn, mem } = await ownedAppAMemory(memoryClass);
    await db.agentSubscription.update({
      where: { userId_agentId: { userId: owner.id, agentId: agent.id } },
      data: { revokedAt: new Date() },
    });
    expect(await tryBothWrites(userSelecting(owner.id, appB.id), urn, node.id)).toBe('update_node wrote');
    expect(await canReadMemory(db, userSelecting(owner.id, appB.id), mem.id, EXPLICIT_REF)).toBe(true);
  });

  it.each(['missing', 'expired'] as const)('#5669 owner reaches the selected App memory with subscription %s', async (state) => {
    const { mem, agent, urn, memUrn, node } = await ownedAppAMemory(memoryClass);
    if (state === 'missing') {
      await db.agentSubscription.delete({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } } });
    } else {
      await db.agentSubscription.update({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } }, data: { expiresAt: new Date(0) } });
    }
    const auth = userSelecting(owner.id, appA.id);
    const mcp = createTestableMcpServer(auth);
    expect(await mcp.callToolText('hadron_list_memories', {})).toContain(mem.urn);
    expect(await mcp.callToolText('hadron_get_node', { urn })).toContain('cat sentinel');
    expect(await mcp.callToolText('hadron_set_active_memory', { memoryUrn: memUrn })).toContain(`Active memory set to: ${memUrn}`);
    expect(await mcp.callToolText('hadron_create_node', { urn: `hrn:node:${mem.urn}:new`, name: 'new', content: 'new' })).toContain('Node saved:');
    expect(await tryBothWrites(auth, urn, node.id)).toBe('update_node wrote');
  });

  it('CONTROL: a pure App key of either App is refused, and nothing is written', async () => {
    const { mem, node, urn } = await ownedAppAMemory(memoryClass);
    for (const appId of [appA.id, appB.id]) {
      expect(await tryBothWrites({ appId, clientId: `app:${appId}` }, urn, node.id)).toBe('cat sentinel');
      expect(await canWriteToMemory(db, { appId }, mem.id, EXPLICIT_REF)).toBe(false);
      expect(await canReadMemory(db, { appId }, mem.id, EXPLICIT_REF)).toBe(false);
    }
  });

  it('#5669 CONTROL: a non-owner with an active subscription and an App key with a revoked owner subscription cannot use the owner arm', async () => {
    const { mem, agent } = await ownedAppAMemory(memoryClass);
    await db.agentSubscription.create({ data: { userId: admin.id, agentId: agent.id, activatedAt: new Date() } });
    await db.agentSubscription.update({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } }, data: { revokedAt: new Date() } });
    const nonOwner = userSelecting(admin.id, appA.id);
    const key = { appId: appA.id, appKeyId: generateId(), clientId: `app:${appA.id}` };
    for (const auth of [nonOwner, key]) {
      expect(await canReadMemory(db, auth, mem.id, EXPLICIT_REF)).toBe(false);
      expect(await canWriteToMemory(db, auth, mem.id, EXPLICIT_REF)).toBe(false);
    }
  });

  it.each(['impersonation', 'run', 'app-key', 'session', 'refused', 'request-session', 'request-refused'] as const)(
    '#5669 CONTROL: revoked subscription and owner identity do not admit %s', async (kind) => {
      const { mem, agent } = await ownedAppAMemory(memoryClass);
      await db.agentSubscription.update({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } }, data: { revokedAt: new Date() } });
      const base = userSelecting(owner.id, appA.id);
      const cases: Record<typeof kind, AuthContext> = {
        impersonation: { ...base, impersonation: { sessionId: generateId(), actorUserId: admin.id, orgId: org.id, expiresAt: new Date(Date.now() + 60_000) } },
        run: { ...base, clientId: `run:${generateId()}` },
        'app-key': { ...base, appKeyId: generateId() },
        session: { ...base, sessionId: generateId() },
        refused: { ...base, sessionBindingRefused: true },
        'request-session': { ...base, requestSession: { sessionId: generateId(), refused: false } },
        'request-refused': { ...base, requestSession: { refused: true } },
      };
      expect(await canReadMemory(db, cases[kind], mem.id, EXPLICIT_REF)).toBe(false);
      expect(await canWriteToMemory(db, cases[kind], mem.id, EXPLICIT_REF)).toBe(false);
    },
  );

  it.each(['user-key', 'scoped-user-key', 'sign-in'] as const)('#5669 admits a verified %s credential after revocation', async (kind) => {
    const { mem, agent } = await ownedAppAMemory(memoryClass);
    await db.agentSubscription.update({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } }, data: { revokedAt: new Date() } });
    const auth: AuthContext = { ...userSelecting(owner.id, appA.id), ...(kind === 'sign-in' ? { signInCredential: true as const } : { signInCredential: undefined, apiKeyId: generateId(), ...(kind === 'scoped-user-key' ? { oauthScopes: ['mcp'] } : {}) }) };
    expect(await canReadMemory(db, auth, mem.id, EXPLICIT_REF)).toBe(true);
    expect(await canWriteToMemory(db, auth, mem.id, EXPLICIT_REF)).toBe(true);
  });

  it('#5669 CONTROL: an unclassified principal with the owner id cannot claim the direct owner arm', async () => {
    const { mem, agent } = await ownedAppAMemory(memoryClass);
    await db.agentSubscription.update({ where: { userId_agentId: { userId: owner.id, agentId: agent.id } }, data: { revokedAt: new Date() } });
    const unknown: AuthContext = { userId: owner.id, appId: appA.id, clientId: 'future:unknown' };
    expect(await canReadMemory(db, unknown, mem.id, EXPLICIT_REF)).toBe(false);
    expect(await canWriteToMemory(db, unknown, mem.id, EXPLICIT_REF)).toBe(false);
  });

  it('CONTROL: a platform OWNER with App B selected is refused on every surface', async () => {
    const { node, urn } = await ownedAppAMemory(memoryClass);
    await db.appMember.create({ data: { appId: appA.id, userId: admin.id, role: 'owner' } });
    expect(await createTestableMcpServer(userSelecting(admin.id, appB.id)).callToolText('hadron_get_node', { urn }))
      .not.toContain('cat sentinel');
    expect(await tryBothWrites(userSelecting(admin.id, appB.id), urn, node.id)).toBe('cat sentinel');
  });

  it('CONTROL: an impersonation of the owner is not substituted', async () => {
    const { mem } = await ownedAppAMemory(memoryClass);
    const impersonating: AuthContext = {
      userId: owner.id, roles: [], appId: appB.id,
      impersonation: { sessionId: generateId(), actorUserId: admin.id, orgId: org.id, expiresAt: new Date(Date.now() + 60_000) },
    };
    expect(await canWriteToMemory(db, impersonating, mem.id, EXPLICIT_REF)).toBe(false);
    expect(await canReadMemory(db, impersonating, mem.id, EXPLICIT_REF)).toBe(false);
  });

  it('CONTROL: inside a bound session the owner is not substituted (a session must not leave its App)', async () => {
    const { mem } = await ownedAppAMemory(memoryClass);
    const inSession = userSelecting(owner.id, appB.id, { sessionId: generateId() });
    expect(await canWriteToMemory(db, inSession, mem.id, EXPLICIT_REF)).toBe(false);
    expect(await canReadMemory(db, inSession, mem.id, EXPLICIT_REF)).toBe(false);
  });

  it('CONTROL: an AppRun on the owner\'s behalf in App B is not substituted (a run acts for its App)', async () => {
    const { mem } = await ownedAppAMemory(memoryClass);
    // runContext's shape: App + on-behalf-of user, clientId run:<id>, no session.
    const run: AuthContext = { appId: appB.id, userId: owner.id, organizationId: org.id, clientId: `run:${generateId()}` };
    expect(await canWriteToMemory(db, run, mem.id, EXPLICIT_REF)).toBe(false);
    expect(await canReadMemory(db, run, mem.id, EXPLICIT_REF)).toBe(false);
  });
});
