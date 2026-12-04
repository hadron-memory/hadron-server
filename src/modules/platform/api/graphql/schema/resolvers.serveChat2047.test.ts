/**
 * #2047 (S10, cor:agt:040:03/:10) — the CHAT surface: an unserveable boot prompt refuses startChat and sendChatMessage with
 * the bind's typed refusal and leaves no chat; an approved one is served with its variables bound to the Agent, never the
 * retired literal prompt (#2712 deleted it); the chat records at start and again only when its served revision changes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { chatNodeByLocOrThrow, cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { computeApprovalHash } from '../../../../core/lib/approvalHash.js';
import { BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_NODE_TYPE, withCompileWrite } from '../../../lib/bootPrompt.js';
import { sha256Hex, type CompiledProvenance } from '../../../lib/bootCompile/provenance.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { recordChatServedIfChanged, serveChatPrompt } from './resolvers.mutation.chat.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
let org: any, user: any, agent: any, app: any, systemMemoryId: string;
const ctx = (): Context => ({ db, roles: ['READER'], userId: user.id });
const code = async (p: Promise<unknown>) => { try { await p; return 'RESOLVED'; } catch (e: any) { return e?.extensions?.code ?? e?.message; } };

const provenance = (): CompiledProvenance => ({
  version: 1,
  occurrences: [{ order: 0, depth: 0, parent: null, kind: 'source', nodeId: 'src', revNo: 1, hash: sha256Hex('src'), selection: { rev: null, approved: true, signed: false } }],
});
async function approve(nodeId: string) {
  const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
  await db.node.update({ where: { id: nodeId }, data: { approvedRevNo: n.revSeq, approvedAt: new Date(), approvedByInfo: 't', approvalHash: computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content }) } });
}
async function compiled(content: string) {
  const node = await withCompileWrite(() => db.node.create({ data: { id: generateId(), memoryId: systemMemoryId, loc: 'boot:compiled', name: 'compiled', content, role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE } }));
  await db.compiledPromptRevision.create({ data: { compiledNodeId: node.id, compiledRevNo: 1, contentHash: sha256Hex(content), targetKind: 'AGENT', targetAgentId: agent.id, provenance: provenance() as never, occurrenceCount: 1 } });
  await approve(node.id);
  await db.agent.update({ where: { id: agent.id }, data: { bootPromptNodeId: node.id, bootPromptUrn: `u:${node.id}` } });
  return node.id as string;
}
async function recompileApproved(nodeId: string, content: string) {
  const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
  await db.nodeRevision.create({ data: { nodeId, memoryId: systemMemoryId, loc: n.loc, name: n.name, content: n.content, revNo: n.revSeq, tags: [], approvedAt: n.approvedAt, approvedByInfo: n.approvedByInfo, approvalHash: n.approvalHash } as never });
  await withCompileWrite(() => db.node.update({ where: { id: nodeId }, data: { content, revSeq: n.revSeq + 1, contentRevSeq: n.revSeq + 1 } }));
  await db.compiledPromptRevision.create({ data: { compiledNodeId: nodeId, compiledRevNo: n.revSeq + 1, contentHash: sha256Hex(content), targetKind: 'AGENT', targetAgentId: agent.id, provenance: provenance() as never, occurrenceCount: 1 } });
  await approve(nodeId);
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'sc-org', urn: 'sc-org' } });
  user = await db.user.create({ data: { githubId: 92047100, githubUsername: 'sc-user', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'chat-agent', visibility: 'ORGANIZATION', description: 'LEGACY {{agent.name}}' }, { db, roles: ['ADMIN'], userId: user.id });
  systemMemoryId = agent.systemMemoryId;
  app = await db.app.create({ data: { id: generateId(), name: 'chat-app', urn: `${org.urn}:chat-app`, organizationId: org.id, appAgents: { create: { agentId: agent.id } } } });
  const nodes = [
    { loc: 'conversations:research', name: 'research', nodeType: 'system', data: { stageOrder: ['scope'], isSetup: false } },
    { loc: 'conversations:research:scope', name: 'scope', nodeType: 'system', data: { promptRef: 'prompts:research:scope' } },
    { loc: 'prompts:research', name: 'research', nodeType: 'system' },
    { loc: 'prompts:research:scope', name: 'scope', nodeType: 'system', content: 'Scope the research.' },
  ];
  for (const n of nodes) await db.node.create({ data: { id: generateId(), memoryId: systemMemoryId, loc: n.loc, name: n.name, nodeType: n.nodeType, data: ((n as any).data ?? null) as any, content: ((n as any).content ?? null) as any } });
});

// loc-scope-ok: counts every chat in the fresh test database
const chatNodes = () => db.node.count({ where: { loc: { startsWith: 'chats:' } } });

describe('#2047 chat', () => {
  it('no pointer: startChat is refused with the typed refusal and creates no chat', async () => {
    const chats = await chatNodes();
    expect(await code(M.startChat({}, { agentRef: agent.id, appRef: app.id }, ctx()))).toBe('BOOT_PROMPT_NOT_SET');
    expect(await chatNodes()).toBe(chats);
  });

  it('serves the approved compiled text with the Agent-bound variables, records once, and never reads the retired prompt', async () => {
    await compiled('You are {{agent.name}}.');
    const start = await M.startChat({}, { agentRef: agent.id, appRef: app.id }, ctx());
    expect(start.systemMessage).toContain('You are chat-agent.');
    expect(start.systemMessage).not.toContain('LEGACY');
    const chatNode = await chatNodeByLocOrThrow(db, start.chatId);
    const recs = await db.servedPrompt.findMany({ where: { chatId: chatNode.id } });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ kind: 'CHAT', ordinal: 1, appId: app.id, agentId: agent.id, pointerLevel: 'AGENT', servedRevSeq: 1 });
    expect(recs[0]!.variables).toMatchObject({ 'agent.name': 'chat-agent', 'worker.name': 'chat-agent' });
    // Never per message.
    for (const m of ['one', 'two']) {
      const turn = await M.sendChatMessage({}, { chatId: start.chatId, userMessage: m }, ctx());
      expect(turn.systemMessage).toContain('You are chat-agent.');
    }
    expect(await db.servedPrompt.count({ where: { chatId: chatNode.id } })).toBe(1);
  });

  it('records again when the served revision changes, and only then', async () => {
    const node = await compiled('v1 {{agent.name}}');
    const start = await M.startChat({}, { agentRef: agent.id, appRef: app.id }, ctx());
    await recompileApproved(node, 'v2 {{agent.name}}');
    const turn = await M.sendChatMessage({}, { chatId: start.chatId, userMessage: 'hi' }, ctx());
    expect(turn.systemMessage).toContain('v2 chat-agent');
    await M.sendChatMessage({}, { chatId: start.chatId, userMessage: 'again' }, ctx());
    const chatNode = await chatNodeByLocOrThrow(db, start.chatId);
    const recs = await db.servedPrompt.findMany({ where: { chatId: chatNode.id }, orderBy: { ordinal: 'asc' } });
    expect(recs.map((r) => [r.ordinal, r.servedRevSeq])).toEqual([[1, 1], [2, 2]]);
  });

  it('an unserveable prompt on a later turn refuses sendChatMessage with the same code', async () => {
    const node = await compiled('v1');
    const start = await M.startChat({}, { agentRef: agent.id, appRef: app.id }, ctx());
    await db.node.update({ where: { id: node }, data: { deletedAt: new Date() } });
    expect(await code(M.sendChatMessage({}, { chatId: start.chatId, userMessage: 'hi' }, ctx()))).toBe('BOOT_PROMPT_TARGET_DELETED');
  });

  it('a chat held in a memory no App owns is served and recorded under no App; only a platform admin reads that record', async () => {
    // #5394: before, the start itself ran with no App (the Agent manager's no-App route) and recorded its serve under no
    // App. That start is retired: with no App identified it is CHAT_APP_NOT_IDENTIFIED and creates no chat. The App-less
    // chat is now a retained pre-#5394 row (an App-less knowledge home that route wrote, holding a chat), and its serve is
    // recorded under no App through the same recorder; the record and its read gate are what stays pinned.
    await db.appAgent.deleteMany({ where: { agentId: agent.id } });
    await db.app.deleteMany({});
    await compiled('Solo {{agent.name}}');
    expect(await code(M.startChat({}, { agentRef: agent.id }, ctx()))).toBe('CHAT_APP_NOT_IDENTIFIED');
    expect(await chatNodes()).toBe(0);
    const home = await db.memory.create({ data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:solo-home`, name: 'solo home', class: 'knowledge',
      visibility: 'ORGANIZATION', userMemoryOfAgentId: agent.id, createdBy: user.id,
    } });
    const chatNode = await db.node.create({ data: { id: generateId(), memoryId: home.id, loc: 'chats:solo', name: 'solo', nodeType: 'record' } });
    const solo = await serveChatPrompt(db, agent, null, null, ctx());
    expect(solo.text).toContain('Solo chat-agent');
    await recordChatServedIfChanged(db, chatNode.id, agent.id, null, solo);
    const recs = await db.servedPrompt.findMany({ where: { chatId: chatNode.id } });
    expect(recs).toHaveLength(1);
    expect(recs[0]!.appId).toBeNull();
    const asAdmin = (roles: string[], extra: Partial<Context> = {}): Context => ({ db, roles: roles as never, userId: user.id, ...extra });
    expect((await (resolvers as any).Chat.servedPrompts({ id: chatNode.id }, {}, asAdmin(['ADMIN']))).total).toBe(1);
    expect(await (resolvers as any).Chat.servedPrompts({ id: chatNode.id }, {}, asAdmin(['READER']))).toEqual({ items: [], total: 0 });
    expect(await (resolvers as any).Chat.servedPrompts({ id: chatNode.id }, {}, asAdmin(['ADMIN'], { impersonation: {} as never }))).toEqual({ items: [], total: 0 });
  });

  it('overlapping turns that resolved DIFFERENT revisions both reach the audit history (a lost ordinal race is retried, not dropped)', async () => {
    const node = await compiled('v1 {{agent.name}}');
    const start = await M.startChat({}, { agentRef: agent.id, appRef: app.id }, ctx());
    const chatNode = await chatNodeByLocOrThrow(db, start.chatId);
    await recompileApproved(node, 'v2 {{agent.name}}');
    const s2 = await serveChatPrompt(db, agent, app.id, null, {db,userId:user.id,roles:['ADMIN']});
    await recompileApproved(node, 'v3 {{agent.name}}');
    const s3 = await serveChatPrompt(db, agent, app.id, null, {db,userId:user.id,roles:['ADMIN']});
    await Promise.all([recordChatServedIfChanged(db, chatNode.id, agent.id, app.id, s2), recordChatServedIfChanged(db, chatNode.id, agent.id, app.id, s3)]);
    const recs = await db.servedPrompt.findMany({ where: { chatId: chatNode.id }, orderBy: { ordinal: 'asc' } });
    expect(recs.map((r) => r.servedRevSeq).sort()).toEqual([1, 2, 3]);
    expect(new Set(recs.map((r) => r.ordinal)).size).toBe(3);
  });
});

// #1772 step 3: a served chat no longer binds the legacy tokens to the Agent.
describe('#1772 step 3: served chat leaves legacy {{name}} / {{role}} tokens as written', () => {
  it('renders {{name}} and {{role}} literally', async () => {
    await db.agent.update({ where: { id: agent.id }, data: { personaRole: 'helper' } });
    await compiled('You are {{name}}, the {{role}}.');
    const start = await M.startChat({}, { agentRef: agent.id, appRef: app.id }, ctx());
    expect(start.systemMessage).toContain('You are {{name}}, the {{role}}.');
  });
});
