/**
 * #3582: missing and concealed chat selectors have one typed HTTP refusal on every chat door.
 * #3598: each refusal's data envelope is null and writes nothing; an admitted read-only caller keeps each door's own
 * write denial (FORBIDDEN), not concealment.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { mintUserApiKey } from '../../../auth/middleware/auth.js';
import { withChatRootLock } from '../../lib/chatRoot.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
let server: Server;
let base: string;
let owner: string, outsider: string, otherOwner: string;
let keys: Record<string, string>;
let memoryId: string, nodeId: string;
const chatId = 'chats:202611060800-chat3582';
const absent = 'chats:202611060800-absent3582';
const operations = [
  ['sendChatMessage', 'mutation($id:String!){sendChatMessage(chatId:$id,userMessage:"hello"){__typename}}'],
  ['processChatResponse', 'mutation($id:String!,$response:JSON!){processChatResponse(chatId:$id,toolResponse:$response){__typename}}'],
  ['saveChatSummary', 'mutation($id:String!){saveChatSummary(chatId:$id,summary:"summary")}'],
  ['updateChatTitle', 'mutation($id:String!){updateChatTitle(chatId:$id,title:"new title")}'],
  ['deleteChat', 'mutation($id:String!){deleteChat(chatId:$id)}'],
  ['chatHistory', 'query($id:String!){chatHistory(chatId:$id){__typename}}'],
] as const;
async function gql(key: string, query: string, id: string) {
  const response = await fetch(base + '/graphql', { method: 'POST', headers: {
    authorization: `Bearer ${key}`, 'content-type': 'application/json',
  }, body: JSON.stringify({ query, variables: { id, response: {} } }) });
  expect(response.status).toBe(200);
  return await response.json() as { data?: unknown; errors?: Array<{ message: string; extensions: Record<string, unknown> }> };
}
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  owner = (await db.user.create({ data: { handle: 'owner3582', roles: ['READER'] } })).id;
  outsider = (await db.user.create({ data: { handle: 'outsider3582', roles: ['READER'] } })).id;
  otherOwner = (await db.user.create({ data: { handle: 'other3582', roles: ['READER'] } })).id;
  const org = await db.organization.create({ data: { name: 'host3582', urn: 'host3582' } });
  const otherOrg = await db.organization.create({ data: { name: 'other3582', urn: 'other3582' } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: owner, role: 'OWNER' },
    { organizationId: otherOrg.id, userId: otherOwner, role: 'OWNER' },
  ] });
  memoryId = (await db.memory.create({ data: { name: 'host3582', urn: 'host3582:memory', class: 'knowledge', organizationId: org.id, createdBy: owner } })).id;
  nodeId = (await db.node.create({ data: { id: generateId(), memoryId, loc: chatId, name: 'private title', nodeType: 'record', createdBy: owner, data: { conversationName: 'old title', messageCount: 0 } } })).id;
  keys = {};
  for (const id of [owner, outsider, otherOwner]) keys[id] = (await mintUserApiKey(db, { userId: id, createdBy: id, label: '3582', issuedVia: 'test', oauthScopes: ['account'] })).rawKey;
});

for (const [name, query] of operations) describe(name, () => {
  for (const caller of ['missing', 'outsider', 'other-org owner'] as const) it('returns the same typed refusal for ' + caller, async () => {
    const before = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const nodesBefore = await db.node.count({ where: { memoryId } });
    const user = caller === 'outsider' ? outsider : caller === 'other-org owner' ? otherOwner : owner;
    const id = caller === 'missing' ? absent : chatId;
    const result = await gql(keys[user], query, id);
    expect(result.errors).toHaveLength(1);
    expect(result.errors![0].extensions).toEqual({ code: 'CHAT_NOT_FOUND' });
    expect(result.errors![0].message).toBe('Chat not found');
    // #3598: the operation's whole envelope is null, and the refusal adds no message, summary or other child.
    expect(result.data).toBeNull();
    expect(await db.node.findUniqueOrThrow({ where: { id: nodeId } })).toEqual(before);
    expect(await db.node.count({ where: { memoryId } })).toBe(nodesBefore);
  });
});
it('the same fixture is a successful title write for its current owner', async () => {
  const result = await gql(keys[owner], operations[3][1], chatId);
  expect(result.errors).toBeUndefined();
  expect(result.data).toEqual({ updateChatTitle: true });
  expect((await db.node.findUniqueOrThrow({ where: { id: nodeId } })).data).toMatchObject({ title: 'new title' });
});
it('an admitted former creator retains the later write denial, not chat concealment', async () => {
  await db.orgMember.deleteMany({ where: { userId: owner } });
  const result = await gql(keys[owner], operations[3][1], chatId);
  expect(result.errors).toHaveLength(1);
  expect(result.errors![0].extensions.code).toBe('FORBIDDEN');
  expect(result.errors![0].message).not.toMatch(/not found/);
});
it('a root that vanishes after selection has the same typed not-found at the actual locked read', async () => {
  const selected = { id: nodeId, memoryId, loc: chatId };
  await db.node.delete({ where: { id: nodeId } });
  const callback = vi.fn();
  await expect(withChatRootLock(db, selected, { id: memoryId, isEncrypted: false }, callback))
    .rejects.toMatchObject({ message: 'Chat not found', extensions: { code: 'CHAT_NOT_FOUND' } });
  expect(callback).not.toHaveBeenCalled();
});

describe('#3598 an admitted read-only caller keeps each mutation door\'s write denial', () => {
  const readerChat = 'chats:202611070900-reader3598';
  let readerKey: string;
  let readerChatId: string;
  beforeEach(async () => {
    // An org READER who created a chat: chatLocFilter admits them by the creator arm, and the memory's write gate refuses.
    const reader = (await db.user.create({ data: { handle: 'reader3598', roles: ['READER'] } })).id;
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    await db.orgMember.create({ data: { organizationId: memory.organizationId!, userId: reader, role: 'READER' } });
    readerChatId = (await db.node.create({ data: { id: generateId(), memoryId, loc: readerChat, name: 'reader chat', nodeType: 'record', createdBy: reader, data: { conversationName: 'reader title', messageCount: 0 } } })).id;
    readerKey = (await mintUserApiKey(db, { userId: reader, createdBy: reader, label: '3598', issuedVia: 'test', oauthScopes: ['account'] })).rawKey;
  });

  it('control: the same caller is admitted to read the chat', async () => {
    const result = await gql(readerKey, operations[5][1], readerChat);
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ chatHistory: [] });
  });

  for (const [name, query] of operations.slice(0, 5)) it(`${name} refuses with FORBIDDEN, a null envelope and no write`, async () => {
    const before = await db.node.findUniqueOrThrow({ where: { id: readerChatId } });
    const nodesBefore = await db.node.count({ where: { memoryId } });
    const result = await gql(readerKey, query, readerChat);
    expect(result.errors).toHaveLength(1);
    expect(result.errors![0].extensions).toEqual({ code: 'FORBIDDEN' });
    expect(result.errors![0].message).toBe('Forbidden: no write access to this memory');
    expect(result.data).toBeNull();
    expect(await db.node.findUniqueOrThrow({ where: { id: readerChatId } })).toEqual(before);
    expect(await db.node.count({ where: { memoryId } })).toBe(nodesBefore);
  });
});
