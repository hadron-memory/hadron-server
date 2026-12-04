/**
 * #5733 PR 1 — the other writers the issue names refuse a `__proto__` JSON key with the same JSON_KEY_RESERVED as
 * updateMemory (resolvers.jsonKeyReserved5733.test.ts): node data and properties through the shared node write core
 * (createNode, updateNode, updateNodeData, updateNodeProperties, inline edges, createObject, updateObject, importNode),
 * the two inline MCP node tools, edges (createEdge, updateEdge) and agent task properties. One pin per writer, each red on
 * main (the write succeeded and the key was silently dropped). A refusal names the path, never a value, writes nothing
 * (no revision, no event) and comes after the caller's access check.
 *
 * MCP note (#5751): zod's `z.record` strips a TOP-level `__proto__` before the tool sees it, so the MCP pins use a nested
 * key; the top level is that issue's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const SECRET = 'SECRETVALUE5733W';
const j = (s: string) => JSON.parse(s) as Record<string, unknown>;
const PROTO_TOP = () => j(`{"__proto__":{"p":"${SECRET}"},"x":2}`);
const PROTO_DEEP = () => j(`{"list":[{"ok":1},{"__proto__":{"p":"${SECRET}"}}]}`);

let admin: any, outsider: any, org: any, memory: any, memoryUrn: string;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] as any, clientId: `user:${userId}` });
const nodes = () => db.node.count({ where: { memoryId: memory.id } });
const revisions = () => db.nodeRevision.count({ where: { memoryId: memory.id } });
const nodeRow = (loc = 'n1') => db.node.findFirstOrThrow({ where: { memoryId: memory.id, loc } });
const make = (loc = 'n1', extra: Record<string, unknown> = {}) =>
  M.createNode({}, { input: { memoryRef: memory.id, loc, name: 'N', content: 'before', ...extra } }, ctx(admin.id));

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-6).toLowerCase();
  admin = await db.user.create({ data: { id: generateId(), handle: `adm5733w-${sfx}`, githubUsername: `adm5733w-${sfx}`, roles: ['READER'] } });
  outsider = await db.user.create({ data: { id: generateId(), handle: `out5733w-${sfx}`, githubUsername: `out5733w-${sfx}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { id: generateId(), name: 'Org 5733w', urn: `jkrw5733-${sfx}.test` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memoryUrn = `${org.urn}:mem`;
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: memoryUrn, name: 'mem', class: 'knowledge', visibility: 'ORGANIZATION' } });
});

const reserved = (p: Promise<unknown>, path: string) =>
  p.then(
    () => { throw new Error(`expected JSON_KEY_RESERVED at ${path}`); },
    (e: any) => {
      expect(e.extensions?.code, String(e.message)).toBe('JSON_KEY_RESERVED');
      expect(e.extensions?.path).toBe(path);
      expect(e.message).toContain(path);
      expect(e.message).not.toContain(SECRET);
    },
  );
const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.extensions?.code ?? e.name}: ${e.message}`);

describe('node write core (#5733): every door that writes through it', () => {
  it('createNode: properties (top level) → refused, no row', async () => {
    await reserved(M.createNode({}, { input: { memoryRef: memory.id, loc: 'n1', name: 'N', properties: PROTO_TOP() } }, ctx(admin.id)), 'properties.__proto__');
    expect(await nodes()).toBe(0);
  });

  it('createNode: data (inside an array) → refused, no row', async () => {
    await reserved(M.createNode({}, { input: { memoryRef: memory.id, loc: 'n1', name: 'N', data: PROTO_DEEP() } }, ctx(admin.id)), 'data.list[1].__proto__');
    expect(await nodes()).toBe(0);
  });

  it('createNode: an inline edge\'s data → refused, no row and no edge', async () => {
    await make('t1');
    const edges = [{ targetRef: (await nodeRow('t1')).id, name: 'uses', data: PROTO_TOP() }];
    await reserved(M.createNode({}, { input: { memoryRef: memory.id, loc: 'n1', name: 'N', edges } }, ctx(admin.id)), 'edges[0].data.__proto__');
    expect(await nodes()).toBe(1);
    expect(await db.edge.count({ where: { memoryId: memory.id } })).toBe(0);
  });

  it('updateNode: data → refused, node and revisions unchanged', async () => {
    await make();
    const before = await nodeRow();
    const revs = await revisions();
    await reserved(M.updateNode({}, { input: { memoryRef: memory.id, loc: 'n1', name: 'N', data: PROTO_TOP() } }, ctx(admin.id)), 'data.__proto__');
    expect(await nodeRow()).toEqual(before);
    expect(await revisions()).toBe(revs);
  });

  it('updateNodeData: a patch key → refused, node and revisions unchanged', async () => {
    await make('n1', { data: { keep: 1 } });
    const before = await nodeRow();
    const revs = await revisions();
    await reserved(M.updateNodeData({}, { nodeRef: before.id, data: PROTO_TOP() }, ctx(admin.id)), 'data.__proto__');
    expect(await nodeRow()).toEqual(before);
    expect(await revisions()).toBe(revs);
  });

  it('updateNodeProperties: a patch key → refused, node and revisions unchanged', async () => {
    await make('n1', { properties: { keep: 1 } });
    const before = await nodeRow();
    const revs = await revisions();
    await reserved(M.updateNodeProperties({}, { nodeRef: before.id, properties: PROTO_DEEP() }, ctx(admin.id)), 'properties.list[1].__proto__');
    expect(await nodeRow()).toEqual(before);
    expect(await revisions()).toBe(revs);
  });

  it('createObject and updateObject: a field value → refused, nothing written', async () => {
    const fields = j(`{"title":"t","meta":{"__proto__":{"p":"${SECRET}"}}}`);
    await reserved(M.createObject({}, { memoryRef: memory.id, type: 'thing', fields }, ctx(admin.id)), 'properties.meta.__proto__');
    expect(await nodes()).toBe(0);
    const made = await M.createObject({}, { memoryRef: memory.id, type: 'thing', fields: { title: 't' } }, ctx(admin.id));
    const before = await db.node.findMany({ where: { memoryId: memory.id } });
    await reserved(M.updateObject({}, { ref: made.urn ?? made.id, fields }, ctx(admin.id)), 'properties.meta.__proto__');
    expect(await db.node.findMany({ where: { memoryId: memory.id } })).toEqual(before);
  });

  it('importNode: properties → refused, no row', async () => {
    await reserved(M.importNode({}, { input: { memoryRef: memory.id, loc: 'n1', name: 'N', content: 'body', contentType: 'text/markdown', properties: PROTO_TOP() } }, ctx(admin.id)), 'properties.__proto__');
    expect(await nodes()).toBe(0);
  });

  it('controls: ordinary keys and a near-miss name store as sent', async () => {
    const data = j('{"c":{"p":1},"x__proto__":2,"list":[{"b":1}]}');
    const properties = j('{"proto":1,"__proto__x":2}');
    await make('n1', { data, properties });
    const row = await nodeRow();
    expect(row.data).toEqual(data);
    expect(row.properties).toEqual(properties);
  });

  it('a caller who cannot write keeps today\'s answer, whatever the JSON holds', async () => {
    const input = (extra: Record<string, unknown>) => ({ input: { memoryRef: memory.id, loc: 'n1', name: 'N', ...extra } });
    const clean = await answer(M.createNode({}, input({ data: { x: 1 } }), ctx(outsider.id)));
    const dirty = await answer(M.createNode({}, input({ data: PROTO_TOP(), properties: PROTO_TOP() }), ctx(outsider.id)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    expect(await nodes()).toBe(0);
  });
});

describe('edges (#5733): createEdge and updateEdge', () => {
  it('createEdge: data → refused, no edge', async () => {
    await make('a'); await make('b');
    const [a, b] = [await nodeRow('a'), await nodeRow('b')];
    await reserved(M.createEdge({}, { sourceRef: a.id, targetRef: b.id, name: 'uses', data: PROTO_TOP() }, ctx(admin.id)), 'data.__proto__');
    expect(await db.edge.count({ where: { memoryId: memory.id } })).toBe(0);
  });

  it('updateEdge: data → refused, edge unchanged', async () => {
    await make('a'); await make('b');
    const [a, b] = [await nodeRow('a'), await nodeRow('b')];
    const edge = await M.createEdge({}, { sourceRef: a.id, targetRef: b.id, name: 'uses', data: { keep: 1 } }, ctx(admin.id));
    const before = await db.edge.findUniqueOrThrow({ where: { id: edge.id } });
    await reserved(M.updateEdge({}, { edgeRef: edge.id, data: PROTO_DEEP() }, ctx(admin.id)), 'data.list[1].__proto__');
    expect(await db.edge.findUniqueOrThrow({ where: { id: edge.id } })).toEqual(before);
  });

  it('a caller who cannot write keeps today\'s answer on createEdge and updateEdge, whatever the JSON holds (#5760 LOCAL F4)', async () => {
    await make('a'); await make('b');
    const [a, b] = [await nodeRow('a'), await nodeRow('b')];
    const edge = await M.createEdge({}, { sourceRef: a.id, targetRef: b.id, name: 'uses', data: { keep: 1 } }, ctx(admin.id));
    const create = (data: unknown) => answer(M.createEdge({}, { sourceRef: a.id, targetRef: b.id, name: 'other', data }, ctx(outsider.id)));
    const update = (data: unknown) => answer(M.updateEdge({}, { edgeRef: edge.id, data }, ctx(outsider.id)));
    const [cleanCreate, cleanUpdate] = [await create({ x: 1 }), await update({ x: 1 })];
    expect(cleanCreate).not.toBe('ok');
    expect(cleanUpdate).not.toBe('ok');
    expect(await create(PROTO_TOP())).toBe(cleanCreate);
    expect(await update(PROTO_DEEP())).toBe(cleanUpdate);
    expect(await db.edge.count({ where: { memoryId: memory.id } })).toBe(1);
  });

  it('control: an edge with ordinary data stores it as sent', async () => {
    await make('a'); await make('b');
    const [a, b] = [await nodeRow('a'), await nodeRow('b')];
    const data = j('{"c":1,"x__proto__":2}');
    const edge = await M.createEdge({}, { sourceRef: a.id, targetRef: b.id, name: 'uses', data }, ctx(admin.id));
    expect((await db.edge.findUniqueOrThrow({ where: { id: edge.id } })).data).toEqual(data);
  });
});

describe('MCP inline node tools (#5733): the node core\'s refusal, after authorization', () => {
  const urn = (loc: string) => `hrn:node:${memoryUrn}:${loc}`;
  const mcp = (userId: string) => createTestableMcpServer({ userId, roles: ['READER'] as any, clientId: `user:${userId}` });
  const shape = (text: string, path: string) => {
    expect(text).toMatch(/\[json_key_reserved\]/);
    expect(text).toContain(path);
    expect(text).not.toContain(SECRET);
  };

  it('hadron_create_node: nested data and properties keys → refused, no row', async () => {
    shape(await mcp(admin.id).callToolText('hadron_create_node', { urn: urn('n1'), name: 'N', data: PROTO_DEEP() }), 'data.list[1].__proto__');
    shape(await mcp(admin.id).callToolText('hadron_create_node', { urn: urn('n1'), name: 'N', properties: j(`{"a":{"__proto__":{"p":"${SECRET}"}}}`) }), 'properties.a.__proto__');
    expect(await nodes()).toBe(0);
  });

  it('hadron_update_node: a nested data key → refused, node and revisions unchanged', async () => {
    await make();
    const before = await nodeRow();
    const revs = await revisions();
    shape(await mcp(admin.id).callToolText('hadron_update_node', { urn: urn('n1'), data: PROTO_DEEP() }), 'data.list[1].__proto__');
    expect(await nodeRow()).toEqual(before);
    expect(await revisions()).toBe(revs);
  });

  it('a caller who cannot write gets the write denial, not the key refusal', async () => {
    await make();
    // #5733 PR 2 (BLIND F7): the answer for the key equals the answer for clean data, so it is the write denial itself and
    // not some unrelated failure that merely lacks the refusal's text.
    for (const [tool, args] of [
      ['hadron_create_node', { urn: urn('n9'), name: 'N' }],
      ['hadron_update_node', { urn: urn('n1') }],
    ] as [string, any][]) {
      const clean = await mcp(outsider.id).callToolText(tool, { ...args, data: { list: [{ ok: 1 }] } });
      const dirty = await mcp(outsider.id).callToolText(tool, { ...args, data: PROTO_DEEP() });
      expect(clean).toMatch(/denied|forbidden|not found|access/i);
      expect(dirty.replace(/\b[0-9a-f]{32}\b/g, '<id>')).toBe(clean.replace(/\b[0-9a-f]{32}\b/g, '<id>'));
    }
    expect(await nodes()).toBe(1);
  });
});

describe('agent task properties (#5733): create and update', () => {
  let app: any, task: any;
  const stored = async (id = task.id) => (await db.agentTask.findUniqueOrThrow({ where: { id } })) as any;
  const changed = (id = task.id) => db.agentTeamEvent.count({ where: { taskId: id, type: 'task.properties-changed' } });

  beforeEach(async () => {
    app = await db.app.create({ data: { organizationId: org.id, name: 'Props', urn: `${org.urn}:props` } });
    await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'owner' } });
    const sys = await db.memory.create({ data: { organizationId: org.id, name: 'Team system', urn: `${org.urn}:team-system`, class: 'system' } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, systemMemoryId: sys.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Head', slug: 'head', heldByUserId: admin.id } });
    task = await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', source: 's', properties: { keep: 1 } } }, ctx(admin.id));
  });

  it('createAgentTask: properties → refused, no task', async () => {
    const count = await db.agentTask.count();
    await reserved(M.createAgentTask({}, { input: { appRef: app.id, title: 'T2', source: 's', properties: PROTO_TOP() } }, ctx(admin.id)), 'properties.__proto__');
    expect(await db.agentTask.count()).toBe(count);
  });

  it('updateAgentTask: properties → refused, value and events unchanged', async () => {
    const events = await changed();
    await reserved(M.updateAgentTask({}, { taskRef: task.id, input: { properties: PROTO_DEEP() } }, ctx(admin.id)), 'properties.list[1].__proto__');
    expect((await stored()).properties).toEqual({ keep: 1 });
    expect(await changed()).toBe(events);
  });

  it('a caller who may not write the task keeps today\'s answer', async () => {
    const clean = await answer(M.updateAgentTask({}, { taskRef: task.id, input: { properties: { x: 1 } } }, ctx(outsider.id)));
    const dirty = await answer(M.updateAgentTask({}, { taskRef: task.id, input: { properties: PROTO_TOP() } }, ctx(outsider.id)));
    expect(clean).not.toBe('ok');
    expect(dirty).toBe(clean);
    expect((await stored()).properties).toEqual({ keep: 1 });
  });

  it('control: ordinary properties store as sent', async () => {
    const value = j('{"c":{"p":1},"x__proto__":2}');
    await M.updateAgentTask({}, { taskRef: task.id, input: { properties: value } }, ctx(admin.id));
    expect((await stored()).properties).toEqual(value);
  });
});
