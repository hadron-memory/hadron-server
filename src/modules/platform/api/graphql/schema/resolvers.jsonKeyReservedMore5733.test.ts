/**
 * #5733 PR 2 — the remaining arbitrary-JSON writers the sweep found refuse a `__proto__` JSON key with JSON_KEY_RESERVED:
 * an App action's payload, dashboard widget and preset config, a session outcome's metadata (GraphQL and REST), a usage
 * event's actionArgs, secret metadata, an AI service configuration's params, a chat response's extracted data and a
 * worklog record's detail. Each pin is red on main: the write succeeded and the key was silently dropped (Prisma's Json
 * writer loses an OWN `__proto__` key; hrn:node:hadronmemory.com:hadron-server:findings:prisma-json-drops-own-proto-key).
 * A refusal names the path and never a value, writes nothing and comes after the caller's access check.
 *
 * Also here: a task clone that NAMES its properties is refused like a create (LOCAL F2 on #5760: the clone's catch only
 * covers properties copied from the stored source, which cannot hold the key).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { recordSessionOutcome } from '../../../lib/sessionOutcome.js';
import { jsonKeyReservedMessage } from '../../../../../shared/lib/jsonKeyReserved.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const SECRET = 'SECRETVALUE5733M';
const j = (s: string) => JSON.parse(s) as Record<string, unknown>;
const PROTO_TOP = () => j(`{"__proto__":{"p":"${SECRET}"},"x":2}`);
const PROTO_DEEP = () => j(`{"list":[{"ok":1},{"__proto__":{"p":"${SECRET}"}}]}`);

let orgId: string, orgAdmin: string, member: string, outsider: string, agentId: string, systemMemoryId: string;
let appId: string, workerId: string, sessionId: string;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'], clientId: `user:${userId}` }) as Context;
const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e?.extensions?.code ?? e?.name}: ${e?.message}`);
const reserved = (p: Promise<unknown>, path: string) =>
  p.then(
    () => { throw new Error(`expected JSON_KEY_RESERVED at ${path}`); },
    (e: any) => {
      expect(e.extensions?.code, String(e.message)).toBe('JSON_KEY_RESERVED');
      expect(e.extensions?.path).toBe(path);
      expect(e.message).toContain(path);
      expect(e.message).not.toContain(SECRET);
      expect(JSON.stringify(e.extensions ?? {})).not.toContain(SECRET);
    },
  );

beforeEach(async () => {
  await cleanDb(db);
  process.env.SECRET_ROOT_KEY = '57'.repeat(32);
  const n = Math.floor(Math.random() * 1_000_000);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'jkm5733', urn: `jkm5733-${n}.example` } })).id;
  const user = async (tag: string, i: number) =>
    (await db.user.create({ data: { id: generateId(), githubId: 573_300_000 + i * 1_000_000 + n, githubUsername: `jkm5733-${tag}-${n}`, roles: ['READER'] } })).id;
  orgAdmin = await user('admin', 1);
  member = await user('member', 2);
  outsider = await user('outsider', 3);
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: orgAdmin, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: orgId, name: 'Team Agent' }, ctx(orgAdmin));
  agentId = agent.id;
  systemMemoryId = agent.systemMemoryId;
  await db.node.create({ data: { id: generateId(), memoryId: systemMemoryId, loc: 'roles:server-engineer', name: 'server-engineer', content: 'You are {{worker.name}}.' } });
  await db.node.create({ data: { id: generateId(), memoryId: systemMemoryId, loc: 'boot:source', name: 'source', content: 'You are {{worker.name}}.', role: 'boot-prompt' } });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Team', urn: `jkm5733-${n}.example:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId: member, role: 'member' } });
  workerId = (await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: 'Anne', slug: 'anne', heldByUserId: member }, select: { id: true },
  })).id;
  sessionId = (await db.session.create({ data: { id: generateId(), appId, workerId, agentId, userId: member }, select: { id: true } })).id;
});

describe('recordAppAction(payload) (#5733 PR 2)', () => {
  const act = (payload: unknown, userId = member) => M.recordAppAction({}, { appRef: appId, code: 'app.team.frozen', payload }, ctx(userId));

  it('refuses a top-level and a nested key, recording no event', async () => {
    const before = await db.agentTeamEvent.count();
    await reserved(act(PROTO_TOP()), 'payload.__proto__');
    await reserved(act(PROTO_DEEP()), 'payload.list[1].__proto__');
    expect(await db.agentTeamEvent.count()).toBe(before);
  });

  it('a caller who does not take part in the App keeps that answer; the ordinary payload records', async () => {
    const clean = await answer(act({ x: 1 }, outsider));
    expect(clean).not.toBe('ok');
    expect(await answer(act(PROTO_TOP(), outsider))).toBe(clean);
    expect(await answer(act(j('{"proto":1,"x__proto__":2}')))).toBe('ok');
  });
});

describe('dashboard widget and preset config (#5733 PR 2)', () => {
  it('setDashboardWidgets(widgets[i].config) refuses and leaves the layout unchanged', async () => {
    await M.setDashboardWidgets({}, { widgets: [{ type: 'USAGE_ACTIVITY', span: 6, rowSpan: 1, config: { kept: 1 } }] }, ctx(member));
    const before = await db.dashboardWidget.findMany({ where: { userId: member } });
    await reserved(M.setDashboardWidgets({}, { widgets: [
      { type: 'USAGE_ACTIVITY', span: 6, rowSpan: 1, config: { ok: 1 } },
      { type: 'MEMORY_STATS', span: 6, rowSpan: 1, config: PROTO_DEEP() },
    ] }, ctx(member)), 'widgets[1].config.list[1].__proto__');
    expect(await db.dashboardWidget.findMany({ where: { userId: member } })).toEqual(before);
  });

  it('createDashboardWidgetPreset(config) and updateDashboardWidgetPreset(config) refuse, writing nothing', async () => {
    await reserved(M.createDashboardWidgetPreset({}, { type: 'USAGE_ACTIVITY', name: 'p', config: PROTO_TOP() }, ctx(member)), 'config.__proto__');
    expect(await db.dashboardWidgetPreset.count()).toBe(0);
    const made = await M.createDashboardWidgetPreset({}, { type: 'USAGE_ACTIVITY', name: 'p', config: { windowDays: 30 } }, ctx(member));
    await reserved(M.updateDashboardWidgetPreset({}, { presetRef: made.id, name: 'renamed', config: PROTO_TOP() }, ctx(member)), 'config.__proto__');
    expect(await db.dashboardWidgetPreset.findUniqueOrThrow({ where: { id: made.id } })).toMatchObject({ name: 'p', config: { windowDays: 30 } });
  });

  it('another user\'s preset keeps its NOT_FOUND, whatever the config holds', async () => {
    const made = await M.createDashboardWidgetPreset({}, { type: 'USAGE_ACTIVITY', name: 'p', config: { windowDays: 30 } }, ctx(member));
    const clean = await answer(M.updateDashboardWidgetPreset({}, { presetRef: made.id, config: { windowDays: 7 } }, ctx(outsider)));
    expect(clean).toMatch(/^NOT_FOUND/);
    expect(await answer(M.updateDashboardWidgetPreset({}, { presetRef: made.id, config: PROTO_TOP() }, ctx(outsider)))).toBe(clean);
  });
});

describe('a session outcome\'s metadata (#5733 PR 2)', () => {
  const outcome = (outcomeMeta: unknown, userId = member) => M.recordSessionOutcome({}, { sessionId, outcome: 0.5, outcomeMeta }, ctx(userId));

  it('GraphQL recordSessionOutcome(outcomeMeta) refuses, writing no outcome', async () => {
    await reserved(outcome(PROTO_DEEP()), 'outcomeMeta.list[1].__proto__');
    expect(await db.session.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({ outcome: null, outcomeMeta: null });
  });

  it('the shared operation answers json_key_reserved only after the write gate', async () => {
    const run = (userId: string, outcomeMeta: unknown) => recordSessionOutcome(db, async () => ctx(userId), { sessionId, outcome: 0.5, outcomeMeta });
    expect(await run(member, PROTO_TOP())).toEqual({ kind: 'json_key_reserved', path: 'outcomeMeta.__proto__' });
    expect(await run(outsider, PROTO_TOP())).toEqual(await run(outsider, { x: 1 }));
    expect((await run(outsider, { x: 1 })).kind).toBe('forbidden');
  });

  describe('REST POST /sessions/:id/outcome', () => {
    let server: Server;
    let base: string;
    beforeEach(async () => {
      // The route's own body: one shared operation, mapped to a status (src/server.ts). Mounted here on the same operation
      // with this test's credential, so the mapping under test is the route's switch.
      const { mapSessionOutcomeResult } = await import('../../../lib/sessionOutcome.js');
      const ex = express();
      ex.use(express.json());
      ex.post('/sessions/:id/outcome', async (req, res) => {
        const { outcome: o, outcomeRef, outcomeMeta } = req.body ?? {};
        const result = await recordSessionOutcome(db, async () => ctx(member), { sessionId: req.params.id, outcome: o, outcomeRef, outcomeMeta });
        const [status, body] = mapSessionOutcomeResult(result);
        res.status(status).json(body);
      });
      await new Promise<void>((resolve) => { server = ex.listen(0, () => resolve()); });
      const addr = server.address();
      base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    });
    afterEach(async () => { await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))); });

    it('a body carrying the key is a 400 naming the path, and nothing is written', async () => {
      const res = await fetch(`${base}/sessions/${sessionId}/outcome`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: `{"outcome":0.5,"outcomeMeta":{"a":{"__proto__":"${SECRET}"}}}`,
      });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: jsonKeyReservedMessage('outcomeMeta.a.__proto__'), code: 'JSON_KEY_RESERVED', path: 'outcomeMeta.a.__proto__' });
      expect(text).not.toContain(SECRET);
      expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).outcome).toBeNull();
    });
  });
});

describe('recordUsage(event.actionArgs) (#5733 PR 2)', () => {
  it('refuses, recording no usage event; ordinary args record', async () => {
    const before = await db.usageEvent.count();
    await reserved(M.recordUsage({}, { event: { type: 'tool_call', actionArgs: PROTO_TOP() } }, ctx(member)), 'actionArgs.__proto__');
    expect(await db.usageEvent.count()).toBe(before);
    await M.recordUsage({}, { event: { type: 'tool_call', actionArgs: { proto: 1 } } }, ctx(member));
    expect(await db.usageEvent.count()).toBe(before + 1);
  });

  it('a caller with no READER role keeps that answer', async () => {
    const none = { db, userId: outsider, roles: [] } as unknown as Context;
    const clean = await answer(M.recordUsage({}, { event: { type: 'tool_call', actionArgs: { x: 1 } } }, none));
    expect(clean).not.toBe('ok');
    expect(await answer(M.recordUsage({}, { event: { type: 'tool_call', actionArgs: PROTO_TOP() } }, none))).toBe(clean);
  });
});

describe('secret metadata (#5733 PR 2)', () => {
  it('a user secret: create and update refuse, writing nothing', async () => {
    await reserved(M.createSecret({}, { ownerType: 'user', name: 'tok', kind: 'generic', value: 'v', metadata: PROTO_TOP() }, ctx(member)), 'metadata.__proto__');
    expect(await db.secret.count()).toBe(0);
    const made = await M.createSecret({}, { ownerType: 'user', name: 'tok', kind: 'generic', value: 'v', metadata: { kept: 1 } }, ctx(member));
    await reserved(M.updateSecret({}, { ref: made.id, metadata: PROTO_DEEP() }, ctx(member)), 'metadata.list[1].__proto__');
    expect((await db.secret.findUniqueOrThrow({ where: { id: made.id } })).metadata).toEqual({ kept: 1 });
  });

  it('an App secret: create refuses, writing nothing', async () => {
    await reserved(M.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 'v', metadata: PROTO_TOP() }, ctx(member)), 'metadata.__proto__');
    expect(await db.secret.count()).toBe(0);
  });

  it('an App secret: a metadata-only update refuses, leaving the metadata and versions unchanged', async () => {
    const made = await M.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 'v', metadata: { kept: 1 } }, ctx(member));
    const versions = await db.secretVersion.count({ where: { secretId: made.id } });
    await reserved(M.updateSecret({}, { ref: made.id, metadata: PROTO_DEEP() }, ctx(member)), 'metadata.list[1].__proto__');
    expect((await db.secret.findUniqueOrThrow({ where: { id: made.id } })).metadata).toEqual({ kept: 1 });
    expect(await db.secretVersion.count({ where: { secretId: made.id } })).toBe(versions);
  });

  it('a caller who may not write the App\'s secrets keeps that answer', async () => {
    const args = (metadata: unknown) => ({ ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 'v', metadata });
    const clean = await answer(M.createSecret({}, args({ x: 1 }), ctx(outsider)));
    expect(clean).not.toBe('ok');
    expect(await answer(M.createSecret({}, args(PROTO_TOP()), ctx(outsider)))).toBe(clean);
  });
});

describe('AI service configuration params (#5733 PR 2)', () => {
  const create = (params: unknown, userId = orgAdmin, name = 'c1') =>
    M.createAiServiceConfig({}, { ownerType: 'ORGANIZATION', ownerRef: orgId, name, provider: 'openai', model: 'm', apiKey: 'k', params }, ctx(userId));

  it('create and update refuse, writing nothing', async () => {
    await reserved(create(j('{"temperature":0.5,"__proto__":{"p":1}}')), 'params.__proto__');
    expect(await db.aiServiceConfig.count()).toBe(0);
    const made = await create({ temperature: 0.5 });
    await reserved(M.updateAiServiceConfig({}, { ref: made.id, params: j('{"temperature":0.2,"x":{"__proto__":1}}') }, ctx(orgAdmin)), 'params.x.__proto__');
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: made.id } })).params).toEqual({ temperature: 0.5 });
  });

  it('a caller who does not administer the owner keeps that answer', async () => {
    const clean = await answer(create({ temperature: 0.5 }, member, 'c2'));
    expect(clean).not.toBe('ok');
    expect(await answer(create(j('{"__proto__":{"p":1}}'), member, 'c2'))).toBe(clean);
  });
});

describe('processChatResponse(toolResponse.data) (#5733 PR 2)', () => {
  beforeEach(async () => {
    for (const [loc, data] of [['config', {}], ['conversations', {}], ['conversations:main', { stageOrder: ['one'] }], ['conversations:main:one', {}]] as const) {
      await db.node.upsert({ where: { loc_memoryId: { loc, memoryId: systemMemoryId } }, update: { data }, create: { memoryId: systemMemoryId, loc, name: loc.split(':').pop()!, nodeType: 'system', data } });
    }
    await serveEveryAgent(db);
  });

  it('refuses before the assistant turn is written', async () => {
    const chat = await M.startChat({}, { agentRef: agentId, conversationName: 'main', appRef: appId }, ctx(orgAdmin));
    const nodesBefore = await db.node.count();
    await reserved(M.processChatResponse({}, { chatId: chat.chatId, toolResponse: { message: 'hi', data: PROTO_DEEP() } }, ctx(orgAdmin)), 'toolResponse.data.list[1].__proto__');
    expect(await db.node.count()).toBe(nodesBefore);
    const ok = await answer(M.processChatResponse({}, { chatId: chat.chatId, toolResponse: { message: 'hi', data: { proto: 1 } } }, ctx(orgAdmin)));
    expect(ok).toBe('ok');
  });
});

describe('recordTeamWork(detail) (#5733 PR 2)', () => {
  const record = (detail: unknown, userId = member) =>
    M.recordTeamWork({}, { appRef: appId, sessionRef: sessionId, tool: 'github', kind: 'pr', ref: 'o/r#1', action: 'opened', detail }, ctx(userId));

  it('refuses, writing no worklog node', async () => {
    const before = await db.node.count();
    await reserved(record(PROTO_TOP()), 'detail.__proto__');
    expect(await db.node.count()).toBe(before);
  });

  it('a caller who may not record keeps that answer', async () => {
    const clean = await answer(record({ x: 1 }, outsider));
    expect(clean).not.toBe('ok');
    expect(await answer(record(PROTO_TOP(), outsider))).toBe(clean);
  });
});

describe('a task clone that names its properties is refused like a create (#5760 LOCAL F2)', () => {
  it('cloneAgentTask(input.properties) refuses, creating no task', async () => {
    const source = await M.createAgentTask({}, { input: { appRef: appId, title: 'source', status: 'backlog', properties: { kept: 1 } } }, ctx(member));
    const before = await db.agentTask.count();
    await reserved(M.cloneAgentTask({}, { taskRef: source.id, input: { properties: PROTO_TOP() } }, ctx(member)), 'properties.__proto__');
    expect(await db.agentTask.count()).toBe(before);
  });
});
