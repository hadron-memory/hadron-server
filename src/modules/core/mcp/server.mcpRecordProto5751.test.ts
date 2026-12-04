/**
 * #5751 — an MCP tool input declared `z.record(...)` dropped a TOP-LEVEL `__proto__` key in zod's parse, before any guard,
 * so the call answered success and the stored value lacked what was sent. Each input now keeps the key, and the writer
 * behind it refuses `[json_key_reserved] <path>: …` after its access check, writing nothing (#5733's guard and code).
 *
 * Every call goes through a real MCP client over the linked in-memory transport, so the SDK's own zod parse of the tool
 * input runs (`createTestableMcpServer().callTool` skips it and could not be red). The arguments come from `JSON.parse`,
 * which makes `__proto__` an own key, as a JSON-RPC request body does.
 *
 * The GraphQL door `askQuestion` parses its input with the same kind of record (`askInputSchema.grant`), before its
 * access check; it is pinned here at the resolver, with the input from `JSON.parse` as graphql-js hands a variable over.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createMcpServerInstance } from '../../../composition/mcp/server.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
let adminId: string;
let outsiderId: string;
let orgId: string;
let memId: string;
let memUrn: string;
let edgeId: string;
let objectId: string;
/** The admin is an org ADMIN; the outsider holds no role and no membership. */
const rolesOf = (userId: string) => (userId === adminId ? ['ADMIN'] : []);
const ctx = (userId = adminId): Context => ({ db, userId, roles: rolesOf(userId) } as Context);
const auth = (userId: string) => ({ userId, roles: rolesOf(userId), clientId: `user:${userId}` });

async function call(userId: string, tool: string, json: string): Promise<{ isError: boolean; text: string }> {
  const server = createMcpServerInstance(auth(userId) as never, () => undefined, { kind: 'multi-app' });
  const client = new Client({ name: 'proto-5751', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const r = await client.callTool({ name: tool, arguments: JSON.parse(json) });
    const text = ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? '').join('\n');
    return { isError: (r as { isError?: boolean }).isError === true, text };
  } finally {
    await client.close();
    await server.close();
  }
}

const refusal = (path: string) => `[json_key_reserved] ${path}: the key __proto__ cannot be stored. Nothing was changed.`;
const P = '{"__proto__":{"x":1},"keep":1}';
const n = (loc: string) => `${memUrn}:${loc}`;

/** Everything a refused call could have written in the memory. */
const snapshot = async () => ({
  nodes: await db.node.findMany({ where: { memoryId: memId }, orderBy: { id: 'asc' }, select: { id: true, loc: true, revSeq: true, properties: true, data: true, deletedAt: true } }),
  edges: await db.edge.findMany({ where: { id: edgeId }, select: { id: true, data: true, condition: true } }),
  revisions: await db.nodeRevision.count(),
  usage: await db.usageEvent.count({ where: { type: 'action-run' } }),
});

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'proto-org', urn: `proto-${generateId()}` } })).id;
  adminId = (await db.user.create({ data: { handle: `admin-${generateId()}`, roles: ['ADMIN'] } })).id;
  outsiderId = (await db.user.create({ data: { handle: `out-${generateId()}`, roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const mem = await M.createMemory({}, { orgRef: orgId, name: 'proto' }, ctx());
  memId = mem.id;
  memUrn = mem.urn;
  await M.updateMemory(null, { ref: memId, schema: { objectTypes: { rec: { fields: { a: { type: 'text' } } } } } }, ctx());
  for (const loc of ['one', 'two']) {
    const r = await call(adminId, 'hadron_create_node', JSON.stringify({ urn: n(loc), name: loc }));
    expect(r.isError, r.text).toBe(false);
  }
  const [one, two] = await Promise.all(['one', 'two'].map((loc) => db.node.findFirstOrThrow({ where: { memoryId: memId, loc } })));
  edgeId = (await db.edge.create({ data: { id: generateId(), sourceId: one.id, targetId: two.id, memoryId: memId, loc: 'references' } as never })).id;
  objectId = (await M.createObject(null, { memoryRef: memId, type: 'rec', fields: { a: 'x' } }, ctx())).id;
});

/** tool, the call's JSON with a top-level `__proto__` in the input under test, the refusal path. */
const CASES: Array<[string, () => string, string]> = [
  ['hadron_create_node properties', () => `{"urn":"${n('three')}","name":"three","properties":${P}}`, 'properties.__proto__'],
  ['hadron_create_node data', () => `{"urn":"${n('three')}","name":"three","data":${P}}`, 'data.__proto__'],
  ['hadron_update_node properties', () => `{"urn":"${n('one')}","properties":${P}}`, 'properties.__proto__'],
  ['hadron_update_node data', () => `{"urn":"${n('one')}","data":${P}}`, 'data.__proto__'],
  ['hadron_update_node_data data', () => `{"nodeUrn":"${n('one')}","data":${P}}`, 'data.__proto__'],
  ['hadron_create_object fields', () => `{"memoryUrn":"${memUrn}","type":"rec","fields":${P}}`, 'properties.__proto__'],
  ['hadron_update_object fields', () => `{"ref":"${objectId}","fields":${P}}`, 'properties.__proto__'],
  ['hadron_update_edge data', () => `{"edgeRef":"${edgeId}","data":${P}}`, 'data.__proto__'],
  ['hadron_run_action args', () => `{"urn":"${n('one')}","args":${P}}`, 'args.__proto__'],
  ['hadron_run_task args', () => `{"urn":"${n('one')}","args":${P}}`, 'args.__proto__'],
  ['hadron_create_task properties', () => `{"urn":"${n('tasks:t')}","name":"t","properties":${P}}`, 'properties.__proto__'],
  ['hadron_create_task data', () => `{"urn":"${n('tasks:t')}","name":"t","data":${P}}`, 'data.__proto__'],
  ['hadron_create_review properties', () => `{"urn":"${n('reviews:r')}","name":"r","properties":${P}}`, 'properties.__proto__'],
  ['hadron_create_review data', () => `{"urn":"${n('reviews:r')}","name":"r","data":${P}}`, 'data.__proto__'],
];

describe('#5751 a top-level __proto__ on a stored MCP JSON input reaches the guard', () => {
  it.each(CASES)('%s is refused [json_key_reserved] with the path, writing nothing', async (label, json, path) => {
    const tool = label.split(' ')[0];
    const before = await snapshot();
    const r = await call(adminId, tool, json());
    expect(r.text).toBe(refusal(path));
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/"x"|keep/);
    expect(await snapshot()).toEqual(before);
  });

  it.each(CASES)('%s: an outsider gets the same answer with and without the key', async (label, json) => {
    const tool = label.split(' ')[0];
    const withKey = await call(outsiderId, tool, json());
    const without = await call(outsiderId, tool, json().replace('"__proto__":{"x":1},', ''));
    expect(withKey).toEqual(without);
    expect(withKey.text).not.toMatch(/json_key_reserved/);
  });

  it('hadron_update_edge condition: a top-level __proto__ is a JSONLogic operator, refused as one (as GraphQL does), not stored as {}', async () => {
    // On main the key was stripped and the remaining `{}` is a valid, always-firing condition, stored silently. The key now
    // reaches the condition validator, which runs before the access gate for every condition and answers from the input
    // alone (INVALID_EDGE_CONDITION, DISALLOWED_OPERATOR), the same answer the GraphQL door gives the same JSON.
    const before = await snapshot();
    const json = `{"edgeRef":"${edgeId}","condition":{"__proto__":{"x":1}}}`;
    const r = await call(adminId, 'hadron_update_edge', json);
    expect(r).toEqual({ isError: true, text: "operator '__proto__' is not in the v1 allowlist" });
    expect(await snapshot()).toEqual(before);
    expect(await call(outsiderId, 'hadron_update_edge', json)).toEqual(r);
  });

  it('a non-object is still refused as input, and null still clears where it did', async () => {
    const arr = await call(adminId, 'hadron_update_node_data', `{"nodeUrn":"${n('one')}","data":[1]}`);
    expect(arr.isError).toBe(true);
    expect(arr.text).toMatch(/expected record, received array/);
    const nul = await call(adminId, 'hadron_update_node_data', `{"nodeUrn":"${n('one')}","data":null}`);
    expect(nul.text).toMatch(/expected record, received null/);
    const cleared = await call(adminId, 'hadron_update_edge', `{"edgeRef":"${edgeId}","condition":null,"data":null}`);
    expect(cleared.isError, cleared.text).toBe(false);
  });

  it('control: the same object without the key is stored', async () => {
    const r = await call(adminId, 'hadron_update_node_data', `{"nodeUrn":"${n('one')}","data":{"keep":1}}`);
    expect(r.isError, r.text).toBe(false);
    expect((await db.node.findFirstOrThrow({ where: { memoryId: memId, loc: 'one' } })).data).toMatchObject({ keep: 1 });
  });
});

describe('#5751 askQuestion grant (GraphQL door, the input parse runs before the access check)', () => {
  const ask = (userId: string, logRef: string, grant: string) =>
    M.askQuestion(null, { logRef, input: JSON.parse(`{"title":"Go?","yesno":true,"noRecommendation":{"reason":"r"},"authorizes":true,"tier":"SIGNED","grant":${grant}}`) }, ctx(userId));

  it('a top-level __proto__ in grant is refused JSON_KEY_RESERVED at grant.__proto__, writing nothing', async () => {
    const log = await M.createQuestionLog(null, { memoryRef: memId, loc: 'questions', defaultDeciders: [adminId], eligibleDeciders: [] }, ctx());
    const before = await snapshot();
    await expect(ask(adminId, log.row.id, P)).rejects.toMatchObject({ extensions: { code: 'JSON_KEY_RESERVED', path: 'grant.__proto__' } });
    expect(await snapshot()).toEqual(before);
    const asked = await ask(adminId, log.row.id, '{"keep":1}');
    expect(asked.shown.n).toBe(1);
  });

  it('an outsider gets the same refusal with and without the key', async () => {
    const log = await M.createQuestionLog(null, { memoryRef: memId, loc: 'questions', defaultDeciders: [adminId], eligibleDeciders: [] }, ctx());
    const err = async (grant: string) => {
      try { await ask(outsiderId, log.row.id, grant); } catch (e) { return { m: (e as Error).message, c: (e as { extensions?: unknown }).extensions }; }
      return null;
    };
    const withKey = await err(P);
    expect(withKey).not.toBeNull();
    expect(withKey).toEqual(await err('{"keep":1}'));
  });
});
